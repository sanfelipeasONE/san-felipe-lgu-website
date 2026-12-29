import { requireUser, AuthError } from "@/server/authz/guard";
import { getAdminResolutionById, ResolutionError } from "@/server/resolutions/service";
import { streamCloudinaryDocument } from "@/server/media/cloudinary-documents";

export const instant = false;

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    const user = await requireUser();
    const resolution = await getAdminResolutionById(user, id);

    if (
      !resolution.storagePublicId ||
      !resolution.storageUrl ||
      !resolution.originalFilename
    ) {
      return new Response("Resolution PDF attachment is not available.", {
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
  } catch (err) {
    if (err instanceof AuthError) {
      return new Response(err.message, {
        status: err.statusCode,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "private, no-cache, no-store, must-revalidate",
        },
      });
    }
    if (err instanceof ResolutionError) {
      return new Response(err.message, {
        status: err.statusCode,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "private, no-cache, no-store, must-revalidate",
        },
      });
    }
    return new Response("Resolution not found or unavailable.", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "private, no-cache, no-store, must-revalidate",
      },
    });
  }
}
