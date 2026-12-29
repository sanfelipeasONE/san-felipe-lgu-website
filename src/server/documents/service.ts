import "server-only";
import { prisma } from "@/server/db/client";
import { hasPermission, isSystemScoped } from "@/lib/authz/scope";
import { PERMISSIONS } from "@/server/authz/permissions";
import { AUDIT_ACTIONS } from "@/server/audit/constants";
import { logAuditEvent } from "@/server/audit/service";
import {
  uploadDocumentFile,
  deleteCloudinaryDocument,
} from "@/server/media/cloudinary-documents";
import {
  validateDocumentFile,
  sanitizeFilename,
  formatBytes,
  ALLOWED_DOCUMENT_EXTENSIONS,
  type AllowedDocumentExtension,
  type DocumentInput,
  type DocumentPurpose,
} from "@/lib/validation/documents";
import type { SessionUser } from "@/server/auth/session";
import type { DocumentStatus, Prisma, DocumentPurpose as PrismaDocumentPurpose } from "@prisma/client";

export class DocumentError extends Error {
  constructor(message: string, public readonly statusCode = 400) {
    super(message);
    this.name = "DocumentError";
  }
}

function stripStorageUrl<T extends { storageUrl: string }>(doc: T): Omit<T, "storageUrl"> {
  const { storageUrl: _omitted, ...rest } = doc;
  void _omitted;
  return rest;
}

export interface AdminDocumentFilters {
  search?: string;
  status?: string;
  category?: string | string[];
  purpose?: string;
  officeId?: string;
  page?: number;
  pageSize?: number;
}

/**
 * Lists documents for CMS administrative management with role/scope enforcement.
 * SYSTEM-scope users can see all documents and filter by office.
 * OFFICE-scope users can only see documents belonging to their assigned office.
 */
export async function getAdminDocumentsList(
  user: SessionUser,
  filters?: AdminDocumentFilters
) {
  if (!hasPermission(user, PERMISSIONS.DOCUMENTS_VIEW)) {
    throw new DocumentError("You do not have permission to view documents.", 403);
  }

  const isSystem = isSystemScoped(user);

  // Office-scoped users must have an assigned office and cannot view outside it
  if (!isSystem && !user.officeId) {
    return {
      documents: [],
      total: 0,
      page: 1,
      pageSize: filters?.pageSize || 10,
      totalPages: 0,
    };
  }

  const where: Prisma.DocumentWhereInput = {};

  if (!isSystem) {
    where.officeId = user.officeId!;
  } else if (filters?.officeId) {
    where.officeId = filters.officeId;
  }

  if (filters?.status) {
    where.status = filters.status as DocumentStatus;
  }

  if (filters?.category) {
    if (Array.isArray(filters.category)) {
      where.category = { in: filters.category };
    } else {
      where.category = filters.category;
    }
  }

  if (filters?.purpose) {
    where.purpose = filters.purpose as PrismaDocumentPurpose;
  }

  if (filters?.search && filters.search.trim()) {
    const q = filters.search.trim();
    where.OR = [
      { title: { contains: q, mode: "insensitive" } },
      { description: { contains: q, mode: "insensitive" } },
      { originalFilename: { contains: q, mode: "insensitive" } },
    ];
  }

  const page = Math.max(1, filters?.page || 1);
  const pageSize = Math.max(1, Math.min(100, filters?.pageSize || 10));
  const skip = (page - 1) * pageSize;

  const [total, documents] = await Promise.all([
    prisma.document.count({ where }),
    prisma.document.findMany({
      where,
      skip,
      take: pageSize,
      orderBy: { updatedAt: "desc" },
      include: {
        office: { select: { id: true, name: true, slug: true } },
        createdBy: { select: { id: true, name: true, email: true } },
        updatedBy: { select: { id: true, name: true, email: true } },
      },
    }),
  ]);

  const items = documents.map((doc) => ({
    ...stripStorageUrl(doc),
    downloadUrl: `/api/admin/documents/${doc.id}/download`,
  }));

  return {
    documents: items,
    total,
    page,
    pageSize,
    totalPages: Math.ceil(total / pageSize),
  };
}

/**
 * Retrieves a single document by ID for CMS editing, enforcing office scope.
 */
export async function getAdminDocumentById(user: SessionUser, id: string) {
  if (!hasPermission(user, PERMISSIONS.DOCUMENTS_VIEW)) {
    throw new DocumentError("You do not have permission to view documents.", 403);
  }

  const doc = await prisma.document.findUnique({
    where: { id },
    include: {
      office: { select: { id: true, name: true, slug: true, status: true } },
      createdBy: { select: { id: true, name: true, email: true } },
      updatedBy: { select: { id: true, name: true, email: true } },
    },
  });

  if (!doc) {
    throw new DocumentError("Document not found.", 404);
  }

  // Office scope check
  if (!isSystemScoped(user) && doc.officeId !== user.officeId) {
    throw new DocumentError(
      "You do not have permission to access documents belonging to another office.",
      403
    );
  }

  return {
    ...stripStorageUrl(doc),
    downloadUrl: `/api/admin/documents/${doc.id}/download`,
  };
}

/**
 * Internal server-only lookup for authenticated CMS document streaming routes.
 * Enforces the exact same permission and office scope checks as `getAdminDocumentById`
 * while retaining storageUrl strictly server-side.
 */
export async function getAdminDocumentForDelivery(user: SessionUser, id: string) {
  if (!hasPermission(user, PERMISSIONS.DOCUMENTS_VIEW)) {
    throw new DocumentError("You do not have permission to view documents.", 403);
  }

  const doc = await prisma.document.findUnique({
    where: { id },
    select: {
      id: true,
      officeId: true,
      storagePublicId: true,
      storageUrl: true,
      originalFilename: true,
      mimeType: true,
    },
  });

  if (!doc) {
    throw new DocumentError("Document not found.", 404);
  }

  if (!isSystemScoped(user) && doc.officeId !== user.officeId) {
    throw new DocumentError(
      "You do not have permission to access documents belonging to another office.",
      403
    );
  }

  return doc;
}

/**
 * Creates a new municipal document in DRAFT status.
 * Uploads document file to Cloudinary raw storage and creates database record.
 * Office ownership is strictly derived on the server for OFFICE-scoped users.
 */
export async function createDocument(
  user: SessionUser,
  params: {
    input: DocumentInput;
    fileBuffer: Buffer;
    filename: string;
    mimeType?: string;
    size: number;
  }
) {
  if (!hasPermission(user, PERMISSIONS.DOCUMENTS_CREATE)) {
    throw new DocumentError("You do not have permission to create documents.", 403);
  }

  const isSystem = isSystemScoped(user);
  let targetOfficeId: string | null = null;

  if (isSystem) {
    if (params.input.category === "Bids and Awards Committee (BAC)") {
      // BAC committee authority: officeId is strictly null (no fake office attribution)
      targetOfficeId = null;
    } else if (params.input.officeId) {
      targetOfficeId = params.input.officeId;
    } else {
      throw new DocumentError("An owning municipal office is required.", 400);
    }
  } else {
    if (!user.officeId) {
      throw new DocumentError("Your account does not have an assigned office to own documents.", 403);
    }
    if (params.input.category === "Bids and Awards Committee (BAC)") {
      throw new DocumentError("Office-scoped accounts cannot author BAC committee documents.", 403);
    }
    // Office-scoped users must strictly use their assigned office
    targetOfficeId = user.officeId;
  }

  // Verify target office exists and is ACTIVE if targetOfficeId is non-null
  if (targetOfficeId) {
    const targetOffice = await prisma.office.findUnique({
      where: { id: targetOfficeId },
      select: { id: true, status: true, name: true },
    });

    if (!targetOffice) {
      throw new DocumentError("The selected municipal office does not exist.", 400);
    }

    if (targetOffice.status !== "ACTIVE") {
      throw new DocumentError("Documents can only be assigned to active municipal offices.", 400);
    }
  }

  // Validate uploaded file and verify content signatures
  const fileValidation = validateDocumentFile({
    filename: params.filename,
    size: params.size,
    mimeType: params.mimeType,
    buffer: params.fileBuffer,
  });

  if (!fileValidation.valid || !fileValidation.extension) {
    throw new DocumentError(fileValidation.error || "Invalid document file.", 400);
  }

  // Enforce PDF-only constraint for State of the Municipal Address (SOMA)
  if (params.input.category === "State of the Municipal Address (SOMA)") {
    if (fileValidation.extension !== "pdf") {
      throw new DocumentError(
        "State of the Municipal Address (SOMA) documents must strictly be in PDF format (.pdf).",
        400
      );
    }
  }

  const cleanOriginalFilename = sanitizeFilename(params.filename);

  // Upload raw file to Cloudinary
  const uploadResult = await uploadDocumentFile(params.fileBuffer, {
    filename: cleanOriginalFilename,
    format: fileValidation.extension,
  });

  let createdDocument;
  try {
    createdDocument = await prisma.document.create({
      data: {
        title: params.input.title.trim(),
        description: params.input.description?.trim() || null,
        category: params.input.category?.trim() || null,
        purpose: (params.input.purpose as PrismaDocumentPurpose) || "DOWNLOADABLE_FORM",
        status: "DRAFT",
        officeId: targetOfficeId,
        originalFilename: cleanOriginalFilename,
        storagePublicId: uploadResult.publicId,
        storageUrl: uploadResult.url,
        resourceType: "raw",
        format: uploadResult.format,
        mimeType: params.mimeType || "application/octet-stream",
        bytes: uploadResult.bytes,
        createdById: user.id,
        updatedById: user.id,
      },
      include: {
        office: { select: { id: true, name: true, slug: true } },
      },
    });
  } catch (dbError) {
    // If DB persistence fails, immediately clean up newly uploaded Cloudinary asset
    console.error("[DOCUMENTS] Database creation failed, rolling back uploaded asset:", dbError);
    await deleteCloudinaryDocument(uploadResult.publicId, uploadResult.url);
    throw new DocumentError("Failed to save document record in database.", 500);
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.DOCUMENT_CREATED,
    userId: user.id,
    officeId: targetOfficeId ?? undefined,
    details: {
      documentId: createdDocument.id,
      title: createdDocument.title,
      officeId: targetOfficeId,
      filename: cleanOriginalFilename,
      format: uploadResult.format,
      bytes: uploadResult.bytes,
      storagePublicId: uploadResult.publicId,
      status: createdDocument.status,
    },
  });

  return {
    ...stripStorageUrl(createdDocument),
    downloadUrl: `/api/admin/documents/${createdDocument.id}/download`,
  };
}

/**
 * Updates document metadata and optionally replaces the underlying file asset.
 * Safe replacement order:
 * 1. Upload new asset to Cloudinary
 * 2. Update DB record in transaction
 * 3. Delete old Cloudinary asset only after DB update succeeds
 * 4. If DB update fails, clean up new asset and throw error
 */
export async function updateDocument(
  user: SessionUser,
  id: string,
  params: {
    input: DocumentInput;
    file?: {
      fileBuffer: Buffer;
      filename: string;
      mimeType?: string;
      size: number;
    };
  }
) {
  if (!hasPermission(user, PERMISSIONS.DOCUMENTS_UPDATE)) {
    throw new DocumentError("You do not have permission to update documents.", 403);
  }

  const existing = await prisma.document.findUnique({
    where: { id },
  });

  if (!existing) {
    throw new DocumentError("Document not found.", 404);
  }

  const isSystem = isSystemScoped(user);

  // Office scope check
  if (!isSystem && existing.officeId !== user.officeId) {
    throw new DocumentError("You do not have permission to modify documents belonging to another office.", 403);
  }

  // Optimistic concurrency check
  if (
    params.input.expectedUpdatedAt &&
    existing.updatedAt.toISOString() !== params.input.expectedUpdatedAt
  ) {
    throw new DocumentError(
      "This document was modified by another user. Please refresh to load the latest version before saving.",
      409
    );
  }

  // Determine officeId & normalization
  let targetOfficeId: string | null = existing.officeId;
  const targetCategory =
    params.input.category !== undefined
      ? params.input.category?.trim() || null
      : existing.category;

  if (isSystem) {
    if (targetCategory === "Bids and Awards Committee (BAC)") {
      // Normalization: explicitly saving with BAC selected normalizes officeId to null
      targetOfficeId = null;
    } else if (params.input.officeId !== undefined) {
      if (params.input.officeId === null || params.input.officeId === "") {
        targetOfficeId = null;
      } else if (params.input.officeId !== existing.officeId) {
        const targetOffice = await prisma.office.findUnique({
          where: { id: params.input.officeId },
          select: { id: true, status: true },
        });
        if (!targetOffice) {
          throw new DocumentError("The selected municipal office does not exist.", 400);
        }
        if (targetOffice.status !== "ACTIVE") {
          throw new DocumentError("Documents can only be assigned to active municipal offices.", 400);
        }
        targetOfficeId = params.input.officeId;
      }
    }
  } else {
    if (targetCategory === "Bids and Awards Committee (BAC)") {
      throw new DocumentError("Office-scoped accounts cannot author BAC committee documents.", 403);
    }
  }

  // If a new file is provided, perform safe replacement
  if (params.file) {
    const fileValidation = validateDocumentFile({
      filename: params.file.filename,
      size: params.file.size,
      mimeType: params.file.mimeType,
      buffer: params.file.fileBuffer,
    });

    if (!fileValidation.valid || !fileValidation.extension) {
      throw new DocumentError(fileValidation.error || "Invalid replacement document file.", 400);
    }

    // Enforce PDF-only constraint for State of the Municipal Address (SOMA)
    if (targetCategory === "State of the Municipal Address (SOMA)") {
      if (fileValidation.extension !== "pdf") {
        throw new DocumentError(
          "State of the Municipal Address (SOMA) documents must strictly be in PDF format (.pdf).",
          400
        );
      }
    }

    const cleanFilename = sanitizeFilename(params.file.filename);

    // Step 1: Upload new file first
    const newUploadResult = await uploadDocumentFile(params.file.fileBuffer, {
      filename: cleanFilename,
      format: fileValidation.extension,
    });

    // Step 2: Atomic conditional update with concurrency protection
    let updated;
    try {
      const updateResult = await prisma.document.updateMany({
        where: {
          id,
          updatedAt: existing.updatedAt,
        },
        data: {
          title: params.input.title.trim(),
          description: params.input.description?.trim() || null,
          category: params.input.category?.trim() || null,
          purpose: (params.input.purpose as PrismaDocumentPurpose) ?? existing.purpose,
          officeId: targetOfficeId,
          originalFilename: cleanFilename,
          storagePublicId: newUploadResult.publicId,
          storageUrl: newUploadResult.url,
          format: newUploadResult.format,
          mimeType: params.file.mimeType || "application/octet-stream",
          bytes: newUploadResult.bytes,
          updatedById: user.id,
        },
      });

      if (updateResult.count === 0) {
        // Step 4: If conditional update fails (concurrent update occurred), clean up new upload
        await deleteCloudinaryDocument(newUploadResult.publicId, newUploadResult.url);
        throw new DocumentError(
          "This document was modified by another user. Please refresh to load the latest version before saving.",
          409
        );
      }

      updated = await prisma.document.findUniqueOrThrow({
        where: { id },
        include: {
          office: { select: { id: true, name: true, slug: true } },
        },
      });
    } catch (dbError) {
      if (dbError instanceof DocumentError) throw dbError;
      console.error("[DOCUMENTS] Database update failed during file replacement, rolling back new asset:", dbError);
      await deleteCloudinaryDocument(newUploadResult.publicId, newUploadResult.url);
      throw new DocumentError("Failed to update document record with replacement file.", 500);
    }

    // Step 3: Delete old Cloudinary asset only after DB success
    if (existing.storagePublicId && existing.storagePublicId !== newUploadResult.publicId) {
      const deletedOld = await deleteCloudinaryDocument(existing.storagePublicId, existing.storageUrl);
      if (!deletedOld) {
        console.warn("[DOCUMENTS] Old Cloudinary asset deletion unconfirmed after successful document replacement:", {
          documentId: id,
          oldPublicId: existing.storagePublicId,
        });
      }
    }

    await logAuditEvent({
      action: AUDIT_ACTIONS.DOCUMENT_FILE_REPLACED,
      userId: user.id,
      officeId: targetOfficeId,
      details: {
        documentId: id,
        title: updated.title,
        oldFilename: existing.originalFilename,
        newFilename: cleanFilename,
        oldPublicId: existing.storagePublicId,
        newPublicId: newUploadResult.publicId,
        bytes: newUploadResult.bytes,
      },
    });

    return {
      ...stripStorageUrl(updated),
      downloadUrl: `/api/admin/documents/${updated.id}/download`,
    };
  }

  // Metadata only update (no file replacement) with atomic concurrency protection
  const updateResult = await prisma.document.updateMany({
    where: {
      id,
      updatedAt: existing.updatedAt,
    },
    data: {
      title: params.input.title.trim(),
      description: params.input.description?.trim() || null,
      category: params.input.category?.trim() || null,
      purpose: (params.input.purpose as PrismaDocumentPurpose) ?? existing.purpose,
      officeId: targetOfficeId,
      updatedById: user.id,
    },
  });

  if (updateResult.count === 0) {
    throw new DocumentError(
      "This document was modified by another user. Please refresh to load the latest version before saving.",
      409
    );
  }

  const updated = await prisma.document.findUniqueOrThrow({
    where: { id },
    include: {
      office: { select: { id: true, name: true, slug: true } },
    },
  });

  await logAuditEvent({
    action: AUDIT_ACTIONS.DOCUMENT_UPDATED,
    userId: user.id,
    officeId: targetOfficeId ?? undefined,
    details: {
      documentId: id,
      title: updated.title,
      officeId: targetOfficeId,
      category: updated.category,
    },
  });

  return {
    ...stripStorageUrl(updated),
    downloadUrl: `/api/admin/documents/${updated.id}/download`,
  };
}

/**
 * Publishes a document, transitioning status from DRAFT (or ARCHIVED) to PUBLISHED.
 * Enforces office scope and ensures file asset and active office are present.
 */
export async function publishDocument(
  user: SessionUser,
  id: string,
  expectedUpdatedAt?: string
) {
  if (!hasPermission(user, PERMISSIONS.DOCUMENTS_PUBLISH)) {
    throw new DocumentError("You do not have permission to publish documents.", 403);
  }

  const existing = await prisma.document.findUnique({
    where: { id },
    include: { office: { select: { id: true, status: true } } },
  });

  if (!existing) {
    throw new DocumentError("Document not found.", 404);
  }

  if (!isSystemScoped(user) && existing.officeId !== user.officeId) {
    throw new DocumentError("You do not have permission to publish documents belonging to another office.", 403);
  }

  if (!existing.title || existing.title.trim().length < 3) {
    throw new DocumentError("Cannot publish document with invalid title.", 400);
  }

  const isBacDocument =
    existing.purpose === "OTHER_PUBLIC_DOCUMENT" &&
    existing.category === "Bids and Awards Committee (BAC)";

  if (existing.officeId) {
    if (!existing.office || existing.office.status !== "ACTIVE") {
      throw new DocumentError("Cannot publish documents for an inactive municipal office.", 400);
    }
    if (isBacDocument) {
      throw new DocumentError("BAC committee documents must not be bound to a municipal office.", 400);
    }
  } else if (!isBacDocument) {
    throw new DocumentError("Cannot publish documents without an active owning municipal office.", 400);
  }

  if (!existing.storagePublicId || !existing.storageUrl) {
    throw new DocumentError("Cannot publish a document without an uploaded file asset.", 400);
  }

  if (existing.resourceType !== "raw") {
    throw new DocumentError("Document must use raw storage resource type.", 400);
  }

  if (!ALLOWED_DOCUMENT_EXTENSIONS.includes(existing.format.toLowerCase() as AllowedDocumentExtension)) {
    throw new DocumentError(`Document format ${existing.format} is not supported for publication.`, 400);
  }

  // Optimistic concurrency check
  if (
    expectedUpdatedAt &&
    existing.updatedAt.toISOString() !== expectedUpdatedAt
  ) {
    throw new DocumentError(
      "This document was modified by another user. Please refresh before publishing.",
      409
    );
  }

  const updateResult = await prisma.document.updateMany({
    where: {
      id,
      updatedAt: existing.updatedAt,
    },
    data: {
      status: "PUBLISHED",
      publishedAt: existing.publishedAt || new Date(),
      updatedById: user.id,
    },
  });

  if (updateResult.count === 0) {
    throw new DocumentError(
      "This document was modified by another user. Please refresh before publishing.",
      409
    );
  }

  const published = await prisma.document.findUniqueOrThrow({
    where: { id },
    include: {
      office: { select: { id: true, name: true, slug: true } },
    },
  });

  await logAuditEvent({
    action: AUDIT_ACTIONS.DOCUMENT_PUBLISHED,
    userId: user.id,
    officeId: published.officeId,
    details: {
      documentId: id,
      title: published.title,
      publishedAt: published.publishedAt,
      filename: published.originalFilename,
    },
  });

  return {
    ...stripStorageUrl(published),
    downloadUrl: `/api/admin/documents/${published.id}/download`,
  };
}

/**
 * Archives a published or draft document.
 * Sets status to ARCHIVED.
 * CRITICAL: Archiving preserves the Cloudinary asset in storage for municipal records;
 * it DOES NOT delete the cloud storage asset.
 */
export async function archiveDocument(
  user: SessionUser,
  id: string,
  expectedUpdatedAt?: string
) {
  if (!hasPermission(user, PERMISSIONS.DOCUMENTS_ARCHIVE)) {
    throw new DocumentError("You do not have permission to archive documents.", 403);
  }

  const existing = await prisma.document.findUnique({
    where: { id },
  });

  if (!existing) {
    throw new DocumentError("Document not found.", 404);
  }

  if (!isSystemScoped(user) && existing.officeId !== user.officeId) {
    throw new DocumentError("You do not have permission to archive documents belonging to another office.", 403);
  }

  // Optimistic concurrency check
  if (
    expectedUpdatedAt &&
    existing.updatedAt.toISOString() !== expectedUpdatedAt
  ) {
    throw new DocumentError(
      "This document was modified by another user. Please refresh before archiving.",
      409
    );
  }

  const updateResult = await prisma.document.updateMany({
    where: {
      id,
      updatedAt: existing.updatedAt,
    },
    data: {
      status: "ARCHIVED",
      archivedAt: new Date(),
      updatedById: user.id,
    },
  });

  if (updateResult.count === 0) {
    throw new DocumentError(
      "This document was modified by another user. Please refresh before archiving.",
      409
    );
  }

  const archived = await prisma.document.findUniqueOrThrow({
    where: { id },
    include: {
      office: { select: { id: true, name: true, slug: true } },
    },
  });

  await logAuditEvent({
    action: AUDIT_ACTIONS.DOCUMENT_ARCHIVED,
    userId: user.id,
    officeId: archived.officeId,
    details: {
      documentId: id,
      title: archived.title,
      archivedAt: archived.archivedAt,
      filename: archived.originalFilename,
    },
  });

  return {
    ...stripStorageUrl(archived),
    downloadUrl: `/api/admin/documents/${archived.id}/download`,
  };
}

/**
 * Permanently deletes a Document.
 * - Requires documents.delete permission.
 * - SYSTEM scope: can delete across municipal offices.
 * - OFFICE scope: strictly restricted to own office (doc.officeId === user.officeId).
 * - STAFF: denied permanent deletion.
 * - DEPENDENCY CHECK: Blocks deletion if referenced by:
 *   1. Any JobOpportunity (attachmentDocumentId === id)
 *   2. Any ServicePage (charterDocumentId === id)
 * - Safely cleans up associated Cloudinary file asset.
 * - Records durable audit log (AUDIT_ACTIONS.DOCUMENT_DELETED).
 */
export async function deleteDocument(
  user: SessionUser,
  id: string,
  expectedUpdatedAt?: string
) {
  if (!hasPermission(user, PERMISSIONS.DOCUMENTS_DELETE)) {
    throw new DocumentError("Missing required permission: documents.delete", 403);
  }

  const existing = await prisma.document.findUnique({
    where: { id },
  });

  if (!existing) {
    throw new DocumentError("Document not found.", 404);
  }

  if (!isSystemScoped(user)) {
    if (!user.officeId || existing.officeId !== user.officeId) {
      throw new DocumentError("Access restricted: you may only delete documents belonging to your assigned office.", 403);
    }
  }

  if (
    expectedUpdatedAt &&
    existing.updatedAt.toISOString() !== expectedUpdatedAt
  ) {
    throw new DocumentError(
      "This document was modified by another user. Please refresh and review before deleting.",
      409
    );
  }

  // Dependency Protection Check
  const [jobReferenceCount, charterReferenceCount] = await Promise.all([
    prisma.jobOpportunity.count({
      where: { attachmentDocumentId: id },
    }),
    prisma.servicePage.count({
      where: { charterDocumentId: id },
    }),
  ]);

  if (jobReferenceCount > 0 || charterReferenceCount > 0) {
    throw new DocumentError(
      "This document cannot be permanently deleted because it is currently used by another published or managed resource. Remove the reference before deleting the document.",
      400
    );
  }

  const storagePublicId = existing.storagePublicId;
  const storageUrl = existing.storageUrl;

  await prisma.document.delete({
    where: { id },
  });

  if (storagePublicId) {
    deleteCloudinaryDocument(storagePublicId, storageUrl).catch((err) => {
      console.error("[CLOUDINARY] Failed to clean up deleted document file:", err);
    });
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.DOCUMENT_DELETED,
    userId: user.id,
    officeId: existing.officeId,
    details: {
      documentId: existing.id,
      title: existing.title,
      originalFilename: existing.originalFilename,
      officeId: existing.officeId,
      purpose: existing.purpose,
      previousStatus: existing.status,
      entityType: "Document",
    },
  });

  return { success: true, id: existing.id };
}

/**
 * Public document query.
 * Strictly queries documents with status === "PUBLISHED" belonging to ACTIVE offices.
 * By default, queries only documents with purpose === "DOWNLOADABLE_FORM".
 * Draft and Archived documents are strictly excluded.
 */
export async function getPublishedDocuments(filters?: {
  search?: string;
  category?: string | string[];
  officeId?: string;
  purpose?: DocumentPurpose;
}) {
  const where: Prisma.DocumentWhereInput = {
    status: "PUBLISHED",
    purpose: (filters?.purpose as PrismaDocumentPurpose) ?? "DOWNLOADABLE_FORM",
  };

  if (filters?.officeId) {
    where.officeId = filters.officeId;
    where.office = { status: "ACTIVE" };
  } else {
    // Documents without office (e.g. BAC committee records) or documents from active offices
    where.AND = [
      {
        OR: [
          { officeId: null },
          { office: { status: "ACTIVE" } },
        ],
      },
    ];
  }

  if (filters?.category) {
    if (Array.isArray(filters.category)) {
      where.category = { in: filters.category };
    } else {
      where.category = filters.category;
    }
  }

  if (filters?.search && filters.search.trim()) {
    const q = filters.search.trim();
    const searchConditions: Prisma.DocumentWhereInput[] = [
      { title: { contains: q, mode: "insensitive" } },
      { description: { contains: q, mode: "insensitive" } },
      { originalFilename: { contains: q, mode: "insensitive" } },
    ];
    if (where.AND && Array.isArray(where.AND)) {
      where.AND.push({ OR: searchConditions });
    } else {
      where.OR = searchConditions;
    }
  }

  const documents = await prisma.document.findMany({
    where,
    orderBy: [
      { publishedAt: "desc" },
      { createdAt: "desc" },
    ],
    include: {
      office: {
        select: {
          id: true,
          name: true,
          slug: true,
        },
      },
    },
  });

  return documents.map((doc) => ({
    id: doc.id,
    title: doc.title,
    description: doc.description,
    category: doc.category,
    purpose: doc.purpose,
    originalFilename: doc.originalFilename,
    format: doc.format.toUpperCase(),
    bytes: doc.bytes,
    fileSizeFormatted: formatBytes(doc.bytes),
    publishedAt: doc.publishedAt,
    office: doc.office,
    downloadUrl: `/documents/${doc.id}/download`,
  }));
}

/**
 * Resolves an eligible Citizen's Charter document for public view or download.
 * Security enforcement:
 * - Document must exist in DB.
 * - Document status must be strictly PUBLISHED.
 * - Document purpose must be strictly CITIZENS_CHARTER.
 * - Document must be associated with the published canonical "citizens-charter" ServicePage.
 *
 * Any violation returns null, resulting in a 404 Not Found response.
 */
export async function getEligiblePublicCharterDocument(id: string) {
  if (!id || typeof id !== "string") {
    return null;
  }

  const document = await prisma.document.findUnique({
    where: { id },
    include: {
      charterServicePages: {
        where: {
          serviceKey: "citizens-charter",
          status: "PUBLISHED",
        },
        select: {
          id: true,
          serviceKey: true,
          status: true,
        },
      },
    },
  });

  if (!document) {
    return null;
  }

  // 1. Must be PUBLISHED
  if (document.status !== "PUBLISHED") {
    return null;
  }

  // 2. Purpose must be CITIZENS_CHARTER
  if (document.purpose !== "CITIZENS_CHARTER") {
    return null;
  }

  // 3. Must be associated with the published canonical citizens-charter ServicePage
  if (!document.charterServicePages || document.charterServicePages.length === 0) {
    return null;
  }

  return document;
}

/**
 * Resolves an eligible public document for managed public view or download.
 * Security enforcement:
 * - Document must exist in DB.
 * - Document status must be strictly PUBLISHED.
 * - If purpose is CITIZENS_CHARTER:
 *     Must be associated with the published canonical "citizens-charter" ServicePage.
 * - If purpose is OTHER_PUBLIC_DOCUMENT (e.g. Procurement disclosures):
 *     Must belong to an ACTIVE municipal office.
 * - All other document purposes or unassociated records are strictly denied (null -> 404).
 */
export async function getEligiblePublicDocument(id: string) {
  if (!id || typeof id !== "string") {
    return null;
  }

  const document = await prisma.document.findUnique({
    where: { id },
    include: {
      office: {
        select: {
          id: true,
          status: true,
        },
      },
      charterServicePages: {
        where: {
          serviceKey: "citizens-charter",
          status: "PUBLISHED",
        },
        select: {
          id: true,
          serviceKey: true,
          status: true,
        },
      },
    },
  });

  if (!document) {
    return null;
  }

  // 1. Must be strictly PUBLISHED
  if (document.status !== "PUBLISHED") {
    return null;
  }

  // 2. Citizen's Charter Handbook: must be associated with published charter page
  if (document.purpose === "CITIZENS_CHARTER") {
    if (!document.charterServicePages || document.charterServicePages.length === 0) {
      return null;
    }
    return document;
  }

  // 3. Downloadable Forms & Other Public Documents (Procurement, BAC, SOMA, Forms):
  //    Must belong to an active municipal office OR have no office binding (e.g. BAC disclosures)
  if (
    document.purpose === "OTHER_PUBLIC_DOCUMENT" ||
    document.purpose === "DOWNLOADABLE_FORM"
  ) {
    if (document.officeId && (!document.office || document.office.status !== "ACTIVE")) {
      return null;
    }
    return document;
  }

  // All other purposes (e.g. JOB_ATTACHMENT) are not served via these managed routes
  return null;
}

export { formatBytes } from "@/lib/validation/documents";
