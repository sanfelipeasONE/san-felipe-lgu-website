import "server-only";
import { v2 as cloudinary, type UploadApiResponse } from "cloudinary";

// Configure Cloudinary with server-side environment variables.
// The API secret is strictly confined to server-side code execution.
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
  secure: true,
});

export const ALLOWED_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

export const MAX_IMAGE_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

export interface UploadedImageResult {
  publicId: string;
  url: string;
  width: number;
  height: number;
  format: string;
  bytes: number;
}

const ALLOWED_IMAGE_EXTENSIONS: Record<string, AllowedImageMimeType> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

/**
 * Inspects leading magic bytes of an image buffer to verify its true binary format.
 * Returns the canonical MIME type for JPEG, PNG, or WebP, or null if unrecognized.
 */
export function detectImageFormatFromBuffer(
  buffer: Buffer
): AllowedImageMimeType | null {
  if (!buffer || buffer.length < 3) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }

  // WebP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 && // R
    buffer[1] === 0x49 && // I
    buffer[2] === 0x46 && // F
    buffer[3] === 0x46 && // F
    buffer[8] === 0x57 && // W
    buffer[9] === 0x45 && // E
    buffer[10] === 0x42 && // B
    buffer[11] === 0x50 // P
  ) {
    return "image/webp";
  }

  return null;
}

/**
 * Validates image metadata, extension, MIME type, size, and (when provided) magic bytes.
 */
export function validateImageFile(file: {
  filename?: string;
  size?: number;
  sizeBytes?: number;
  type?: string;
  mimeType?: string;
  buffer?: Buffer;
}): { valid: boolean; error?: string } {
  const fileType = (file.type || file.mimeType || "").trim().toLowerCase();
  const hasExplicitSize =
    file.size !== undefined ||
    file.sizeBytes !== undefined ||
    file.buffer !== undefined;
  const fileSize = file.buffer?.length ?? file.size ?? file.sizeBytes ?? 0;

  if (!ALLOWED_IMAGE_MIME_TYPES.includes(fileType as AllowedImageMimeType)) {
    return {
      valid: false,
      error: `Unsupported image format (${fileType}). Only JPEG, PNG, and WebP are accepted.`,
    };
  }

  if (hasExplicitSize && fileSize <= 0) {
    return {
      valid: false,
      error: "Image file is empty. Please upload a valid JPEG, PNG, or WebP image.",
    };
  }

  if (fileSize > MAX_IMAGE_FILE_SIZE_BYTES) {
    return {
      valid: false,
      error: `File size exceeds the 10 MB maximum limit (received ${(fileSize / (1024 * 1024)).toFixed(1)} MB).`,
    };
  }

  if (file.filename && file.filename.trim().length > 0) {
    const trimmedName = file.filename.trim().toLowerCase();
    const dotIndex = trimmedName.lastIndexOf(".");
    const ext = dotIndex >= 0 ? trimmedName.slice(dotIndex) : "";
    const expectedMimeForExt = ALLOWED_IMAGE_EXTENSIONS[ext];
    if (!expectedMimeForExt) {
      return {
        valid: false,
        error: `Unsupported image file extension (${ext || "none"}). Only .jpg, .jpeg, .png, and .webp files are accepted.`,
      };
    }
    if (expectedMimeForExt !== fileType) {
      return {
        valid: false,
        error: `Image file extension (${ext}) does not match declared MIME type (${fileType}).`,
      };
    }
  }

  if (file.buffer !== undefined) {
    const detectedMime = detectImageFormatFromBuffer(file.buffer);
    if (!detectedMime) {
      return {
        valid: false,
        error:
          "Invalid or corrupted image file signature. Only authentic JPEG, PNG, and WebP images are accepted.",
      };
    }
    if (detectedMime !== fileType) {
      return {
        valid: false,
        error: `Image file contents (${detectedMime}) do not match declared MIME type (${fileType}).`,
      };
    }
  }

  return { valid: true };
}

export { validateImageFile as validateNewsImageUpload };

export type AllowedFeaturedImageModule = "news" | "business-permits" | "jobs" | "tourism";

/**
 * Derives the server-controlled Cloudinary destination folder for a closed category/type.
 * - News: san-felipe-lgu/news/<year>
 * - Business Permits: san-felipe-lgu/services/business-permits/<year>
 * - Jobs: san-felipe-lgu/jobs/<year>
 * - Tourism: san-felipe-lgu/tourism/<year>
 */
export function getMunicipalCloudinaryFolder(
  module: AllowedFeaturedImageModule,
  year: string | number = new Date().getFullYear()
): string {
  switch (module) {
    case "news":
      return `san-felipe-lgu/news/${year}`;
    case "business-permits":
      return `san-felipe-lgu/services/business-permits/${year}`;
    case "jobs":
      return `san-felipe-lgu/jobs/${year}`;
    case "tourism":
      return `san-felipe-lgu/tourism/${year}`;
  }
}

/**
 * Generates server-authorized upload parameters and signature for Cloudinary.
 * CRITICAL: The API secret is strictly used server-side to sign the request parameters
 * and is never returned in the payload. Fails closed if any Cloudinary credential
 * environment variable is missing.
 */
export function generateCloudinaryUploadSignature(options?: {
  module?: AllowedFeaturedImageModule;
  folder?: string;
  timestamp?: number;
}): {
  signature: string;
  timestamp: number;
  apiKey: string;
  cloudName: string;
  folder: string;
} {
  const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim();
  const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();

  if (!apiSecret || !apiKey || !cloudName) {
    throw new Error(
      "Cloudinary credentials are not configured. Refusing to sign upload request."
    );
  }

  const timestamp = options?.timestamp || Math.round(new Date().getTime() / 1000);
  const folder = options?.module
    ? getMunicipalCloudinaryFolder(options.module)
    : options?.folder || getMunicipalCloudinaryFolder("news");

  const paramsToSign = {
    folder,
    timestamp,
  };

  const signature = cloudinary.utils.api_sign_request(paramsToSign, apiSecret);

  return {
    signature,
    timestamp,
    apiKey,
    cloudName,
    folder,
  };
}

/**
 * Uploads an image buffer to Cloudinary under the official municipal asset hierarchy.
 * Controlled server-side destination folder: san-felipe-lgu/<module>/<year>/...
 */
export async function uploadFeaturedImage(
  buffer: Buffer,
  module: AllowedFeaturedImageModule,
  options?: {
    year?: string | number;
    filename?: string;
  }
): Promise<UploadedImageResult> {
  if (!detectImageFormatFromBuffer(buffer)) {
    throw new Error(
      "Invalid image binary signature. Only authentic JPEG, PNG, and WebP files may be uploaded."
    );
  }

  const folder = getMunicipalCloudinaryFolder(module, options?.year);

  return new Promise<UploadedImageResult>((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: "image",
        allowed_formats: ["jpg", "jpeg", "png", "webp"],
        transformation: [
          { quality: "auto" },
          { fetch_format: "auto" },
        ],
      },
      (error, result: UploadApiResponse | undefined) => {
        if (error || !result) {
          console.error("[CLOUDINARY] Upload error:", error?.message || "Unknown error");
          return reject(new Error("Failed to upload image to Cloudinary storage."));
        }

        resolve({
          publicId: result.public_id,
          url: result.secure_url,
          width: result.width,
          height: result.height,
          format: result.format,
          bytes: result.bytes,
        });
      }
    );

    uploadStream.end(buffer);
  });
}

/**
 * Uploads a news featured image.
 */
export async function uploadNewsFeaturedImage(
  buffer: Buffer,
  options?: {
    year?: string | number;
    filename?: string;
  }
): Promise<UploadedImageResult> {
  return uploadFeaturedImage(buffer, "news", options);
}

/**
 * Uploads a service (e.g. Business Permits) featured image.
 */
export async function uploadServiceFeaturedImage(
  buffer: Buffer,
  options?: {
    year?: string | number;
    filename?: string;
  }
): Promise<UploadedImageResult> {
  return uploadFeaturedImage(buffer, "business-permits", options);
}

/**
 * Uploads a job opportunity featured image.
 */
export async function uploadJobFeaturedImage(
  buffer: Buffer,
  options?: {
    year?: string | number;
    filename?: string;
  }
): Promise<UploadedImageResult> {
  return uploadFeaturedImage(buffer, "jobs", options);
}

/**
 * Uploads a tourism entry featured image.
 */
export async function uploadTourismFeaturedImage(
  buffer: Buffer,
  options?: {
    year?: string | number;
    filename?: string;
  }
): Promise<UploadedImageResult> {
  return uploadFeaturedImage(buffer, "tourism", options);
}

/**
 * Deletes an existing image asset from Cloudinary by its public ID.
 * Wrapped in best-effort safety so deletions do not throw unhandled exceptions.
 */
export async function deleteCloudinaryAsset(publicId: string): Promise<boolean> {
  try {
    const res = await cloudinary.uploader.destroy(publicId, {
      invalidate: true,
      resource_type: "image",
    });
    return res.result === "ok";
  } catch (err) {
    console.error("[CLOUDINARY] Asset deletion warning for publicId:", publicId, err);
    return false;
  }
}

/**
 * Generates an optimized, responsive delivery URL with on-the-fly Cloudinary transformations.
 */
export function getOptimizedImageUrl(
  publicId: string,
  options?: {
    width?: number;
    height?: number;
    crop?: "fill" | "fit" | "limit" | "thumb";
  }
): string {
  return cloudinary.url(publicId, {
    secure: true,
    quality: "auto",
    fetch_format: "auto",
    width: options?.width,
    height: options?.height,
    crop: options?.crop || "fill",
  });
}
