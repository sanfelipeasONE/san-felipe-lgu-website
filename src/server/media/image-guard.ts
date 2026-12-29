import "server-only";
import { prisma } from "@/server/db/client";
import {
  deleteCloudinaryAsset,
  type AllowedFeaturedImageModule,
} from "@/server/media/cloudinary";

/**
 * Canonical Cloudinary public ID prefixes for each CMS module.
 * Must stay strictly aligned with `getMunicipalCloudinaryFolder()` in `cloudinary.ts`.
 */
export const MODULE_IMAGE_PREFIXES: Record<AllowedFeaturedImageModule, string> = {
  news: "san-felipe-lgu/news/",
  "business-permits": "san-felipe-lgu/services/business-permits/",
  jobs: "san-felipe-lgu/jobs/",
  tourism: "san-felipe-lgu/tourism/",
};

const SAFE_SEGMENT_PATTERN = /^\d{4}\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/;

/**
 * Validates that a Cloudinary public ID belongs strictly to the specified CMS module
 * and contains no path traversal, whitespace, query strings, or control characters.
 */
export function isPublicIdOwnedByModule(
  publicId: string | null | undefined,
  module: AllowedFeaturedImageModule
): boolean {
  if (!publicId || typeof publicId !== "string") {
    return false;
  }

  const trimmed = publicId.trim();
  if (trimmed !== publicId || trimmed.length === 0 || trimmed.length > 300) {
    return false;
  }

  if (
    trimmed.includes("..") ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    return false;
  }

  const prefix = MODULE_IMAGE_PREFIXES[module];
  if (!trimmed.startsWith(prefix)) {
    return false;
  }

  const remainder = trimmed.slice(prefix.length);
  return SAFE_SEGMENT_PATTERN.test(remainder);
}

/**
 * Validates that a featured image URL is a valid HTTPS Cloudinary image URL
 * belonging to the municipality's configured Cloudinary cloud name.
 */
export function isValidCloudinaryImageUrl(
  url: string | null | undefined,
  options?: { cloudName?: string }
): boolean {
  if (!url || typeof url !== "string") {
    return false;
  }

  const trimmed = url.trim();
  if (trimmed !== url || trimmed.length === 0 || trimmed.length > 1000) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== "https:") {
    return false;
  }

  if (parsed.hostname !== "res.cloudinary.com") {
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
      `^\\/${escapedCloud}\\/image\\/(upload|authenticated)\\/.+`
    );
    return cloudRegex.test(parsed.pathname);
  }

  return /^\/[a-zA-Z0-9_-]+\/image\/(upload|authenticated)\/.+/.test(
    parsed.pathname
  );
}

/**
 * Validates client-supplied featured image metadata against the target module
 * and configured Cloudinary cloud name.
 *
 * Preserves existing persisted image metadata when unchanged (to avoid breaking
 * edits of historical records), while strictly enforcing ownership on any new
 * or changed featured image.
 */
export function validateModuleImageInput(params: {
  module: AllowedFeaturedImageModule;
  publicId?: string | null;
  url?: string | null;
  existingPublicId?: string | null;
  existingUrl?: string | null;
  cloudName?: string;
}): { valid: boolean; error?: string } {
  // Both omitted -> preserving existing image
  if (params.publicId === undefined && params.url === undefined) {
    return { valid: true };
  }

  const normPublicId =
    params.publicId === undefined || params.publicId === null || params.publicId.trim() === ""
      ? null
      : params.publicId.trim();
  const normUrl =
    params.url === undefined || params.url === null || params.url.trim() === ""
      ? null
      : params.url.trim();

  // Both empty/null -> clearing image
  if (normPublicId === null && normUrl === null) {
    return { valid: true };
  }

  // Mismatched pair (one provided without the other)
  if (!normPublicId || !normUrl) {
    return {
      valid: false,
      error: "Both featured image public ID and image URL must be provided together.",
    };
  }

  // Preserving unchanged existing record metadata
  if (
    params.existingPublicId &&
    normPublicId === params.existingPublicId &&
    normUrl === (params.existingUrl ?? null)
  ) {
    return { valid: true };
  }

  if (!isPublicIdOwnedByModule(normPublicId, params.module)) {
    return {
      valid: false,
      error: `Invalid featured image identifier: asset does not belong to the ${params.module} module.`,
    };
  }

  if (!isValidCloudinaryImageUrl(normUrl, { cloudName: params.cloudName })) {
    return {
      valid: false,
      error: "Invalid featured image URL: images must be hosted on the municipality's configured Cloudinary storage.",
    };
  }

  return { valid: true };
}

/**
 * Counts remaining database references to a Cloudinary image public ID
 * across ALL image-bearing tables (News, Tourism, Services, Jobs).
 */
export async function countImageAssetReferences(publicId: string): Promise<number> {
  if (!publicId) {
    return 0;
  }

  const [newsCount, tourismCount, serviceCount, jobCount] = await Promise.all([
    prisma.newsArticle.count({ where: { featuredImagePublicId: publicId } }),
    prisma.tourismEntry.count({ where: { featuredImagePublicId: publicId } }),
    prisma.servicePage.count({ where: { featuredImagePublicId: publicId } }),
    prisma.jobOpportunity.count({ where: { featuredImagePublicId: publicId } }),
  ]);

  return newsCount + tourismCount + serviceCount + jobCount;
}

/**
 * Safely deletes a Cloudinary image asset ONLY IF:
 * 1. Its public ID belongs strictly to `expectedModule`'s canonical folder prefix.
 * 2. Zero records across News, Tourism, Services, and Jobs reference that public ID.
 *
 * Prevents cross-module IDOR deletion and accidental deletion of shared assets.
 */
export async function safeDeleteModuleImageAsset(
  publicId: string | null | undefined,
  expectedModule: AllowedFeaturedImageModule,
  deleteAssetFn: (id: string) => Promise<boolean> = deleteCloudinaryAsset
): Promise<boolean> {
  if (!publicId) {
    return false;
  }

  if (!isPublicIdOwnedByModule(publicId, expectedModule)) {
    console.warn(
      `[SECURITY] Blocked Cloudinary image deletion for publicId "${publicId}" outside module "${expectedModule}".`
    );
    return false;
  }

  try {
    const remainingRefs = await countImageAssetReferences(publicId);
    if (remainingRefs > 0) {
      return false;
    }

    return await deleteAssetFn(publicId);
  } catch (err) {
    console.error(
      `[CLOUDINARY] Failed during safe asset deletion check for "${publicId}":`,
      err
    );
    return false;
  }
}
