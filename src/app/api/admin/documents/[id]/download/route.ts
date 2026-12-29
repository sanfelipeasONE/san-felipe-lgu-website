import { requireUser, AuthError } from "@/server/authz/guard";
import { getAdminDocumentForDelivery, DocumentError } from "@/server/documents/service";
import { streamCloudinaryDocument } from "@/server/media/cloudinary-documents";

export const instant = false;

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    const user = await requireUser();
    const doc = await getAdminDocumentForDelivery(user, id);

    return streamCloudinaryDocument({
      storagePublicId: doc.storagePublicId,
      storageUrl: doc.storageUrl,
      originalFilename: doc.originalFilename,
      mimeType: doc.mimeType,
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
    if (err instanceof DocumentError) {
      return new Response(err.message, {
        status: err.statusCode,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "private, no-cache, no-store, must-revalidate",
        },
      });
    }
    return new Response("Document not found or unavailable.", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "private, no-cache, no-store, must-revalidate",
      },
    });
  }
}
