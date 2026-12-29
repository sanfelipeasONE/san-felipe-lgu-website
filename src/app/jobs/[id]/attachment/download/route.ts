import { prisma } from "@/server/db/client";
import { streamCloudinaryDocument } from "@/server/media/cloudinary-documents";

export const instant = false;

/**
 * Managed public download route for a published job opportunity's official attachment.
 * Enforces:
 * - Job opportunity exists and is strictly PUBLISHED.
 * - Job opportunity belongs to an ACTIVE municipal office.
 * - Attached document exists and is strictly PUBLISHED.
 * Streams the file server-side without exposing raw Cloudinary URLs.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  if (!id || typeof id !== "string") {
    return new Response("Attachment not found or unavailable.", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "private, no-cache, no-store, must-revalidate",
      },
    });
  }

  const job = await prisma.jobOpportunity.findUnique({
    where: { id },
    select: {
      status: true,
      office: { select: { status: true } },
      attachmentDocument: {
        select: {
          status: true,
          storagePublicId: true,
          storageUrl: true,
          originalFilename: true,
          mimeType: true,
        },
      },
    },
  });

  if (
    !job ||
    job.status !== "PUBLISHED" ||
    job.office?.status !== "ACTIVE" ||
    !job.attachmentDocument ||
    job.attachmentDocument.status !== "PUBLISHED"
  ) {
    return new Response("Attachment not found or unavailable.", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "private, no-cache, no-store, must-revalidate",
      },
    });
  }

  return streamCloudinaryDocument({
    storagePublicId: job.attachmentDocument.storagePublicId,
    storageUrl: job.attachmentDocument.storageUrl,
    originalFilename: job.attachmentDocument.originalFilename,
    mimeType: job.attachmentDocument.mimeType,
    disposition: "attachment",
  });
}
