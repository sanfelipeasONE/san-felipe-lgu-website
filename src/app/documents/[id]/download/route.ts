import { getEligiblePublicDocument } from "@/server/documents/service";
import { streamCloudinaryDocument } from "@/server/media/cloudinary-documents";

export const instant = false;

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const doc = await getEligiblePublicDocument(id);

  if (!doc) {
    return new Response("Document not found or unavailable.", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "private, no-cache, no-store, must-revalidate",
      },
    });
  }

  return streamCloudinaryDocument({
    storagePublicId: doc.storagePublicId,
    storageUrl: doc.storageUrl,
    originalFilename: doc.originalFilename,
    mimeType: doc.mimeType,
    disposition: "attachment",
  });
}
