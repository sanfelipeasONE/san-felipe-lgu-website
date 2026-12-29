import "server-only";
import { v2 as cloudinary, type UploadApiResponse } from "cloudinary";
import { sanitizeFilename, type AllowedDocumentExtension } from "@/lib/validation/documents";

// Configure Cloudinary with server-side environment variables.
// The API secret is strictly confined to server-side code execution.
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
  secure: true,
});

export type CloudinaryRawDeliveryType = "authenticated" | "upload";

export const DEFAULT_SIGNED_DOCUMENT_TTL_SECONDS = 60;
const MIN_SIGNED_DOCUMENT_TTL_SECONDS = 15;
const MAX_SIGNED_DOCUMENT_TTL_SECONDS = 300;
export const UPSTREAM_DOCUMENT_FETCH_TIMEOUT_MS = 15_000;

const ALLOWED_DOCUMENT_MIME_TYPES = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

export interface UploadedDocumentResult {
  publicId: string;
  url: string;
  format: string;
  bytes: number;
}

/**
 * Infers the Cloudinary delivery type ("authenticated" vs legacy "upload") from a persisted storageUrl.
 * Preserves full compatibility with existing production documents uploaded prior to authenticated delivery.
 */
export function getCloudinaryRawDeliveryType(
  storageUrl?: string | null
): CloudinaryRawDeliveryType {
  if (storageUrl && storageUrl.includes("/raw/authenticated/")) {
    return "authenticated";
  }
  return "upload";
}

/**
 * Validates that a persisted Cloudinary document URL belongs to res.cloudinary.com
 * and (when configured) the municipality's Cloudinary cloud name.
 * Prevents SSRF if a database record were ever tampered with.
 */
export function isValidCloudinaryDocumentUrl(
  url: string | null | undefined,
  options?: { cloudName?: string }
): boolean {
  if (!url || typeof url !== "string") {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }

  if (parsed.protocol !== "https:" || parsed.hostname !== "res.cloudinary.com") {
    return false;
  }

  if (parsed.pathname.includes("..")) {
    return false;
  }

  const configuredCloudName = (
    options?.cloudName ??
    process.env.CLOUDINARY_CLOUD_NAME ??
    ""
  ).trim();

  if (
    configuredCloudName &&
    configuredCloudName !== "YOUR_CLOUD_NAME" &&
    configuredCloudName !== "san_felipe_dev_cloud"
  ) {
    const escapedCloud = configuredCloudName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const cloudRegex = new RegExp(
      `^\\/${escapedCloud}\\/raw\\/(authenticated|upload)\\/.+`
    );
    return cloudRegex.test(parsed.pathname);
  }

  return /^\/[a-zA-Z0-9_-]+\/raw\/(authenticated|upload)\/.+/.test(
    parsed.pathname
  );
}

/**
 * Uploads a raw document buffer to Cloudinary under the official municipal document hierarchy
 * using authenticated delivery (`type: "authenticated"`).
 * Direct unauthenticated requests to Cloudinary for these assets are rejected with 401.
 * Folder structure: san-felipe-lgu/documents/<year> (or custom folderPrefix)
 * Uses resource_type: "raw" for PDF, DOC, DOCX, XLS, XLSX.
 */
export async function uploadDocumentFile(
  buffer: Buffer,
  options: {
    filename: string;
    format: AllowedDocumentExtension;
    year?: string | number;
    folderPrefix?: string;
  }
): Promise<UploadedDocumentResult> {
  const year = options.year || new Date().getFullYear();
  const basePrefix = options.folderPrefix || "san-felipe-lgu/documents";
  const folder = `${basePrefix}/${year}`;
  const cleanBase = sanitizeFilename(options.filename).replace(/\.[^/.]+$/, "");
  // Include unique timestamp/random suffix and extension in public_id for raw assets
  const uniqueId = `${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
  const publicId = `${folder}/${cleanBase}-${uniqueId}.${options.format}`;

  return new Promise<UploadedDocumentResult>((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        public_id: publicId,
        resource_type: "raw",
        type: "authenticated",
        invalidate: true,
      },
      (error, result: UploadApiResponse | undefined) => {
        if (error || !result) {
          console.error("[CLOUDINARY-DOCUMENTS] Upload error:", error?.message || "Unknown error");
          return reject(new Error("Failed to upload document file to cloud storage."));
        }

        resolve({
          publicId: result.public_id,
          url: result.secure_url,
          format: options.format,
          bytes: result.bytes,
        });
      }
    );

    uploadStream.end(buffer);
  });
}

/**
 * Safely deletes a raw document asset from Cloudinary by its public ID.
 * Automatically targets the matching delivery type ("authenticated" vs legacy "upload")
 * and falls back if storageUrl was not provided.
 * Wrapped in best-effort safety so deletions do not crash the caller.
 */
export async function deleteCloudinaryDocument(
  publicId: string,
  storageUrl?: string | null
): Promise<boolean> {
  if (!publicId) return false;

  const primaryType: CloudinaryRawDeliveryType = storageUrl
    ? getCloudinaryRawDeliveryType(storageUrl)
    : "authenticated";

  try {
    const res = await cloudinary.uploader.destroy(publicId, {
      resource_type: "raw",
      type: primaryType,
      invalidate: true,
    });
    if (res.result === "ok") {
      return true;
    }

    // If storageUrl wasn't passed and the asset wasn't found under primaryType, try the alternate type
    if (!storageUrl && res.result === "not found") {
      const fallbackType: CloudinaryRawDeliveryType =
        primaryType === "authenticated" ? "upload" : "authenticated";
      const fallbackRes = await cloudinary.uploader.destroy(publicId, {
        resource_type: "raw",
        type: fallbackType,
        invalidate: true,
      });
      return fallbackRes.result === "ok";
    }

    return false;
  } catch (err) {
    console.error("[CLOUDINARY-DOCUMENTS] Asset deletion warning for publicId:", publicId, err);
    return false;
  }
}

/**
 * Generates a short-lived server-side signed fetch URL for a Cloudinary raw document.
 * CRITICAL: This URL contains a time-bounded HMAC signature (`expires_at`) and `api_key`
 * and MUST only be used server-side for streaming — never returned directly to the browser.
 */
export function getSignedDocumentFetchUrl(
  publicId: string,
  options?: {
    storageUrl?: string | null;
    ttlSeconds?: number;
    attachment?: boolean;
  }
): string {
  if (!publicId) {
    throw new Error("Document storage public ID is required.");
  }

  const deliveryType = getCloudinaryRawDeliveryType(options?.storageUrl);
  const requestedTtl = options?.ttlSeconds ?? DEFAULT_SIGNED_DOCUMENT_TTL_SECONDS;
  const clampedTtl = Math.max(
    MIN_SIGNED_DOCUMENT_TTL_SECONDS,
    Math.min(MAX_SIGNED_DOCUMENT_TTL_SECONDS, Math.floor(requestedTtl))
  );
  const expiresAt = Math.floor(Date.now() / 1000) + clampedTtl;

  const hasCloudinaryCredentials = Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET &&
      process.env.CLOUDINARY_CLOUD_NAME !== "YOUR_CLOUD_NAME"
  );

  if (deliveryType === "authenticated") {
    if (!hasCloudinaryCredentials) {
      throw new Error("Cloudinary credentials are required to sign authenticated document requests.");
    }
    return cloudinary.utils.private_download_url(publicId, "", {
      resource_type: "raw",
      type: "authenticated",
      expires_at: expiresAt,
      attachment: Boolean(options?.attachment),
    });
  }

  // Legacy public raw/upload asset: prefer signed private_download_url when credentials exist,
  // or fall back to the validated storageUrl for read-only compatibility.
  if (hasCloudinaryCredentials) {
    return cloudinary.utils.private_download_url(publicId, "", {
      resource_type: "raw",
      type: "upload",
      expires_at: expiresAt,
      attachment: Boolean(options?.attachment),
    });
  }

  if (options?.storageUrl && isValidCloudinaryDocumentUrl(options.storageUrl)) {
    return options.storageUrl;
  }

  throw new Error("Unable to resolve a valid Cloudinary URL for document delivery.");
}

/**
 * Generates an official download URL for a raw document asset (legacy compatibility helper).
 * New code should use managed application routes (`/documents/[id]/download`, `/resolutions/[id]/download`,
 * `/jobs/[id]/attachment/download`, or `/api/admin/documents/[id]/download`) that stream server-side.
 */
export function getDocumentDownloadUrl(publicId: string, originalFilename?: string): string {
  if (!publicId) return "";

  let attachmentFlag = "attachment";
  if (originalFilename) {
    const cleanBase = sanitizeFilename(originalFilename)
      .replace(/\.[^/.]+$/, "")
      .replace(/[^\w-]/g, "_")
      .trim();
    if (cleanBase) {
      attachmentFlag = `attachment:${cleanBase}`;
    }
  }

  return cloudinary.url(publicId, {
    resource_type: "raw",
    secure: true,
    flags: attachmentFlag,
  });
}

function buildContentDisposition(
  disposition: "inline" | "attachment",
  originalFilename?: string | null
): string {
  const safeName = sanitizeFilename(originalFilename || "document.pdf");
  const asciiFallback = safeName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(safeName);
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function resolveSafeDocumentMimeType(mimeType?: string | null, filename?: string | null): string {
  if (mimeType && ALLOWED_DOCUMENT_MIME_TYPES.has(mimeType.toLowerCase())) {
    return mimeType.toLowerCase();
  }
  const lowerName = (filename || "").toLowerCase();
  if (lowerName.endsWith(".pdf")) return "application/pdf";
  if (lowerName.endsWith(".docx")) {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  if (lowerName.endsWith(".doc")) return "application/msword";
  if (lowerName.endsWith(".xlsx")) {
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  }
  if (lowerName.endsWith(".xls")) return "application/vnd.ms-excel";
  return "application/octet-stream";
}

export interface StreamDocumentParams {
  storagePublicId: string;
  storageUrl: string;
  originalFilename: string;
  mimeType?: string | null;
  disposition: "inline" | "attachment";
  ttlSeconds?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

/**
 * Fetches a Cloudinary raw document server-side using a short-lived signed URL
 * and streams the bytes directly to the caller with strict security headers.
 *
 * Security guarantees:
 * - Never exposes raw Cloudinary URLs, API keys, or HMAC signatures to the browser.
 * - Enforces `Cache-Control: private, no-cache, no-store, must-revalidate` so revoked/archived
 *   documents cannot be served from shared caches.
 * - Supports both newly uploaded `type: "authenticated"` assets and legacy `type: "upload"` assets.
 */
export async function streamCloudinaryDocument(
  params: StreamDocumentParams
): Promise<Response> {
  if (!params.storagePublicId || !isValidCloudinaryDocumentUrl(params.storageUrl)) {
    return new Response("Document storage reference is invalid or unavailable.", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "private, no-cache, no-store, must-revalidate",
      },
    });
  }

  let fetchUrl: string;
  try {
    fetchUrl = getSignedDocumentFetchUrl(params.storagePublicId, {
      storageUrl: params.storageUrl,
      ttlSeconds: params.ttlSeconds ?? DEFAULT_SIGNED_DOCUMENT_TTL_SECONDS,
      attachment: false,
    });
  } catch (err) {
    console.error("[CLOUDINARY-DOCUMENTS] Failed to sign document fetch URL:", err);
    return new Response("Document is temporarily unavailable.", {
      status: 502,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "private, no-cache, no-store, must-revalidate",
      },
    });
  }

  const doFetch = params.fetchFn ?? fetch;
  const timeoutMs =
    params.timeoutMs && params.timeoutMs > 0
      ? params.timeoutMs
      : UPSTREAM_DOCUMENT_FETCH_TIMEOUT_MS;

  let upstream: Response;
  try {
    upstream = await doFetch(fetchUrl, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const isTimeout =
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError");
    console.error(
      `[CLOUDINARY-DOCUMENTS] Upstream fetch ${isTimeout ? "timed out" : "failed"}:`,
      err instanceof Error ? err.name : "UnknownError"
    );
    return new Response(
      isTimeout
        ? "Document retrieval timed out. Please try again."
        : "Failed to retrieve document from storage.",
      {
        status: isTimeout ? 504 : 502,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "private, no-cache, no-store, must-revalidate",
        },
      }
    );
  }

  if (!upstream.ok || !upstream.body) {
    if (upstream.body) {
      await upstream.body.cancel().catch(() => {});
    }
    console.error(
      `[CLOUDINARY-DOCUMENTS] Upstream storage returned HTTP ${upstream.status} for publicId="${params.storagePublicId}"`
    );
    return new Response("Document file could not be retrieved.", {
      status: upstream.status === 404 ? 404 : 502,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "private, no-cache, no-store, must-revalidate",
      },
    });
  }

  const contentType = resolveSafeDocumentMimeType(params.mimeType, params.originalFilename);
  const contentDisposition = buildContentDisposition(
    params.disposition,
    params.originalFilename
  );

  const headers = new Headers({
    "Content-Type": contentType,
    "Content-Disposition": contentDisposition,
    "Cache-Control": "private, no-cache, no-store, must-revalidate",
    Pragma: "no-cache",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": params.disposition === "inline" ? "SAMEORIGIN" : "DENY",
    "Content-Security-Policy":
      params.disposition === "inline"
        ? "default-src 'none'; frame-ancestors 'self'"
        : "default-src 'none'; frame-ancestors 'none'",
  });

  const contentLength = upstream.headers.get("content-length");
  if (contentLength) {
    headers.set("Content-Length", contentLength);
  }

  return new Response(upstream.body, {
    status: 200,
    headers,
  });
}
