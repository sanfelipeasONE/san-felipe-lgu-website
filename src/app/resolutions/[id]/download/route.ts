import { getEligiblePublicResolution } from "@/server/resolutions/service";
import { streamCloudinaryDocument } from "@/server/media/cloudinary-documents";

export const instant = false;

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const resolution = await getEligiblePublicResolution(id);

  if (!resolution) {
    return new Response("Resolution not found or unavailable.", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "private, no-cache, no-store, must-revalidate",
      },
    });
  }

  return streamCloudinaryDocument({
    storagePublicId: resolution.storagePublicId,
    storageUrl: resolution.storageUrl,
    originalFilename: resolution.originalFilename,
    mimeType: resolution.mimeType,
    disposition: "attachment",
  });
}
