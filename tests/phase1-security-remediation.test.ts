// Standalone test mock for server-only marker package
const serverOnlyPath = require.resolve("server-only");
require.cache[serverOnlyPath] = {
  id: serverOnlyPath,
  filename: serverOnlyPath,
  loaded: true,
  exports: {},
  children: [],
  paths: [],
} as unknown as NodeJS.Module;

import assert from "assert";
import fs from "fs";
import path from "path";

async function runPhase1SecurityRemediationTests() {
  console.log("=====================================================================");
  console.log("PHASE 1 SECURITY REMEDIATION TEST SUITE (FIND-01 & FIND-02)");
  console.log("=====================================================================\n");

  const { prisma } = await import("../src/server/db/client");
  const {
    isPublicIdOwnedByModule,
    isValidCloudinaryImageUrl,
    validateModuleImageInput,
    countImageAssetReferences,
    safeDeleteModuleImageAsset,
  } = await import("../src/server/media/image-guard");
  const {
    getCloudinaryRawDeliveryType,
    isValidCloudinaryDocumentUrl,
    getSignedDocumentFetchUrl,
    streamCloudinaryDocument,
    UPSTREAM_DOCUMENT_FETCH_TIMEOUT_MS,
  } = await import("../src/server/media/cloudinary-documents");
  const {
    getAdminDocumentsList,
    getAdminDocumentById,
    getAdminDocumentForDelivery,
    DocumentError,
  } = await import("../src/server/documents/service");
  const { getAdminServicePage } = await import("../src/server/services/service");
  const {
    createJobOpportunity,
    updateJobOpportunity,
    JobError,
  } = await import("../src/server/jobs/service");
  const {
    createNewsArticle,
    deleteNewsArticle,
    getAdminNewsList,
    getAdminNewsById,
    updateNewsArticle,
    publishNewsArticle,
    archiveNewsArticle,
    removeNewsFeaturedImage,
    getPublicPublishedNews,
    NewsError,
  } = await import("../src/server/news/service");
  const { getVisibleNavSections } = await import("../src/config/admin-navigation");
  const { createUserSchema } = await import("../src/lib/validation/users");
  const { MUNICIPAL_OFFICIALS_DATA } = await import("../src/config/officials-data");
  const { ASSETS } = await import("../src/config/assets");
  const {
    createTourismEntry,
    deleteTourismEntry,
  } = await import("../src/server/tourism/service");
  const { GET: getDocViewRoute } = await import("../src/app/documents/[id]/view/route");
  const { GET: getDocDownloadRoute } = await import("../src/app/documents/[id]/download/route");
  const { GET: getResViewRoute } = await import("../src/app/resolutions/[id]/view/route");
  const { GET: getResDownloadRoute } = await import("../src/app/resolutions/[id]/download/route");
  const { GET: getJobAttachmentRoute } = await import("../src/app/jobs/[id]/attachment/download/route");
  const { GET: getAdminDocViewRoute } = await import("../src/app/api/admin/documents/[id]/view/route");
  const { GET: getAdminResViewRoute } = await import("../src/app/api/admin/resolutions/[id]/view/route");

  let passed = 0;
  let failed = 0;

  function testAssert(condition: unknown, label: string) {
    if (condition) {
      console.log(`  ✓ PASS: ${label}`);
      passed++;
    } else {
      console.error(`  ✗ FAIL: ${label}`);
      failed++;
    }
  }

  const cloudName =
    process.env.CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_CLOUD_NAME !== "YOUR_CLOUD_NAME"
      ? process.env.CLOUDINARY_CLOUD_NAME
      : "test-cloud";

  const makeValidImageUrl = (publicId: string) =>
    `https://res.cloudinary.com/${cloudName}/image/upload/v1700000000/${publicId}.jpg`;

  // =========================================================================
  // SECTION 1: FIND-01 — Module Image Ownership & URL Validation (Unit)
  // =========================================================================
  console.log("--- SECTION 1: FIND-01 Image Ownership & URL Validation ---");

  testAssert(
    isPublicIdOwnedByModule("san-felipe-lgu/jobs/2026/vacancy-abc123", "jobs"),
    "Valid jobs publicId accepted for jobs module"
  );
  testAssert(
    !isPublicIdOwnedByModule("san-felipe-lgu/news/2026/article-abc123", "jobs"),
    "News publicId rejected for jobs module (cross-module IDOR blocked)"
  );
  testAssert(
    !isPublicIdOwnedByModule("san-felipe-lgu/tourism/2026/beach-1", "jobs"),
    "Tourism publicId rejected for jobs module"
  );
  testAssert(
    !isPublicIdOwnedByModule("san-felipe-lgu/jobs/2026/../news/2026/article-1", "jobs"),
    "Path traversal publicId rejected"
  );
  testAssert(
    !isPublicIdOwnedByModule("san-felipe-lgu/jobs/2026/img?foo=bar", "jobs"),
    "Query string in publicId rejected"
  );
  testAssert(
    isValidCloudinaryImageUrl(
      `https://res.cloudinary.com/${cloudName}/image/upload/v1/san-felipe-lgu/jobs/2026/a.jpg`,
      { cloudName }
    ),
    "Valid Cloudinary image URL matching configured cloudName accepted"
  );
  testAssert(
    !isValidCloudinaryImageUrl(
      "https://res.cloudinary.com/attacker-cloud/image/upload/v1/evil.jpg",
      { cloudName: "san-felipe-prod" }
    ),
    "Foreign Cloudinary cloudName URL rejected"
  );
  testAssert(
    !isValidCloudinaryImageUrl("https://evil.example.com/image.jpg", { cloudName }),
    "Non-Cloudinary external URL rejected"
  );
  testAssert(
    !validateModuleImageInput({
      module: "jobs",
      publicId: "san-felipe-lgu/jobs/2026/a",
      url: null,
    }).valid,
    "Mismatched publicId without url rejected"
  );

  // =========================================================================
  // SECTION 2: FIND-01 — Cross-Module IDOR & Reference Protection (DB)
  // =========================================================================
  console.log("\n--- SECTION 2: FIND-01 Cross-Module IDOR & Reference Protection ---");

  const superAdminRecord = await prisma.user.findFirst({
    where: { role: { slug: "super-admin" }, status: "ACTIVE" },
    include: { role: true },
  });
  const pesoOffice = await prisma.office.findUnique({
    where: { slug: "public-employment-service-office" },
  });
  const sbOffice = await prisma.office.findUnique({
    where: { slug: "office-of-the-sangguniang-bayan" },
  });
  const activeOffice = await prisma.office.findFirst({
    where: { status: "ACTIVE" },
  });

  assert(superAdminRecord, "Active super-admin exists");
  assert(pesoOffice, "Canonical PESO office exists");
  assert(sbOffice, "Canonical SB office exists");
  assert(activeOffice, "Active office exists");

  const superAdminSession: import("../src/server/auth/session").SessionUser = {
    id: superAdminRecord.id,
    name: superAdminRecord.name,
    email: superAdminRecord.email,
    status: "ACTIVE",
    officeId: null,
    office: null,
    roleId: superAdminRecord.roleId,
    role: {
      id: superAdminRecord.role.id,
      name: superAdminRecord.role.name,
      slug: superAdminRecord.role.slug,
      isSystemScope: true,
    },
    isSystemScope: true,
    permissions: [
      "posts.view",
      "posts.create",
      "posts.update",
      "posts.delete",
      "tourism.view",
      "tourism.create",
      "tourism.update",
      "tourism.delete",
      "jobs.view",
      "jobs.create",
      "jobs.update",
      "jobs.delete",
      "documents.view",
      "services.view",
    ],
    sessionId: "test-sec-superadmin",
  };

  const pesoAdminSession: import("../src/server/auth/session").SessionUser = {
    id: superAdminRecord.id,
    name: "Test PESO Admin",
    email: "peso-sec-test@sanfelipe.gov.ph",
    status: "ACTIVE",
    officeId: pesoOffice.id,
    office: {
      id: pesoOffice.id,
      name: pesoOffice.name,
      shortName: pesoOffice.shortName,
      slug: pesoOffice.slug,
    },
    roleId: "role-peso-test",
    role: {
      id: "role-peso-test",
      name: "PESO Admin",
      slug: "peso-admin",
      isSystemScope: false,
    },
    isSystemScope: false,
    permissions: [
      "jobs.view",
      "jobs.create",
      "jobs.update",
      "jobs.publish",
      "jobs.archive",
      "jobs.delete",
    ],
    sessionId: "test-sec-peso",
  };

  const uniqueSuffix = Date.now().toString(36);
  const newsImgId = `san-felipe-lgu/news/2026/sec-victim-news-${uniqueSuffix}`;
  const tourismImgId = `san-felipe-lgu/tourism/2026/sec-victim-tourism-${uniqueSuffix}`;
  const jobImgA = `san-felipe-lgu/jobs/2026/sec-job-a-${uniqueSuffix}`;
  const jobImgB = `san-felipe-lgu/jobs/2026/sec-job-b-${uniqueSuffix}`;

  const createdNewsIds: string[] = [];
  const createdTourismIds: string[] = [];
  const createdJobIds: string[] = [];
  const createdDocIds: string[] = [];
  const createdResIds: string[] = [];

  try {
    // Seed a real News article and Tourism entry with valid images
    const victimNews = await createNewsArticle(superAdminSession, {
      title: `Security Audit Victim News ${uniqueSuffix}`,
      excerpt: "Victim news article excerpt for cross-module IDOR verification.",
      body: "<p>Official news content for security regression test.</p>",
      type: "news",
      category: "GENERAL",
      officeId: activeOffice.id,
      featuredImagePublicId: newsImgId,
      featuredImageUrl: makeValidImageUrl(newsImgId),
      featuredImageAlt: "Official news banner",
    });
    createdNewsIds.push(victimNews.id);

    const victimTourism = await createTourismEntry(superAdminSession, {
      category: "ATTRACTIONS",
      title: `Security Audit Victim Tourism ${uniqueSuffix}`,
      summary: "Victim tourism entry summary for cross-module IDOR verification.",
      body: "<p>Official tourism content for security regression test.</p>",
      featuredImagePublicId: tourismImgId,
      featuredImageUrl: makeValidImageUrl(tourismImgId),
      featuredImageAlt: "Official tourism banner",
    });
    createdTourismIds.push(victimTourism.id);

    // Attack 1: PESO Admin tries to create a job referencing the News article's Cloudinary publicId
    let createIdorBlocked = false;
    try {
      await createJobOpportunity(pesoAdminSession, {
        title: `Forged News Image Job ${uniqueSuffix}`,
        officeId: pesoOffice.id,
        employmentClassification: "PRIVATE",
        employerName: "Test Private Co.",
        featuredImagePublicId: newsImgId,
        featuredImageUrl: makeValidImageUrl(newsImgId),
      });
    } catch (err) {
      createIdorBlocked = err instanceof JobError && err.statusCode === 400;
    }
    testAssert(
      createIdorBlocked,
      "PESO Admin creating job with News featuredImagePublicId is rejected (400)"
    );

    // Create a legitimate job owned by PESO Admin with valid jobs image
    const legitJob = await createJobOpportunity(pesoAdminSession, {
      title: `Legitimate PESO Vacancy ${uniqueSuffix}`,
      officeId: pesoOffice.id,
      employmentClassification: "PRIVATE",
      employerName: "San Felipe Tech Corp",
      featuredImagePublicId: jobImgA,
      featuredImageUrl: makeValidImageUrl(jobImgA),
    });
    createdJobIds.push(legitJob.id);

    // Attack 2: PESO Admin tries to update job to point to Tourism image publicId
    let updateIdorBlocked = false;
    try {
      await updateJobOpportunity(pesoAdminSession, legitJob.id, {
        title: legitJob.title,
        officeId: pesoOffice.id,
        employmentClassification: "PRIVATE",
        employerName: "San Felipe Tech Corp",
        featuredImagePublicId: tourismImgId,
        featuredImageUrl: makeValidImageUrl(tourismImgId),
      });
    } catch (err) {
      updateIdorBlocked = err instanceof JobError && err.statusCode === 400;
    }
    testAssert(
      updateIdorBlocked,
      "PESO Admin updating job with Tourism featuredImagePublicId is rejected (400)"
    );

    // Direct safeDeleteModuleImageAsset guard: cross-module deletion blocked even if called directly
    const deleteCalls: string[] = [];
    const mockDelete = async (id: string) => {
      deleteCalls.push(id);
      return true;
    };

    const crossModDeleted = await safeDeleteModuleImageAsset(newsImgId, "jobs", mockDelete);
    testAssert(
      crossModDeleted === false && deleteCalls.length === 0,
      "safeDeleteModuleImageAsset blocks deleting a news asset from jobs module"
    );

    // Cross-table reference protection: referenced job image cannot be deleted
    const refCount = await countImageAssetReferences(jobImgA);
    testAssert(refCount === 1, "countImageAssetReferences finds active job image reference");

    const refDeleted = await safeDeleteModuleImageAsset(jobImgA, "jobs", mockDelete);
    testAssert(
      refDeleted === false && deleteCalls.length === 0,
      "safeDeleteModuleImageAsset refuses to delete an image still referenced in DB"
    );

    // Replacement rollback: stale expectedUpdatedAt fails with 409 and does NOT delete old image
    let staleBlocked = false;
    try {
      await updateJobOpportunity(
        pesoAdminSession,
        legitJob.id,
        {
          title: legitJob.title,
          officeId: pesoOffice.id,
          employmentClassification: "PRIVATE",
          employerName: "San Felipe Tech Corp",
          featuredImagePublicId: jobImgB,
          featuredImageUrl: makeValidImageUrl(jobImgB),
          expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
        },
        { deleteAsset: mockDelete }
      );
    } catch (err) {
      staleBlocked = err instanceof JobError && err.statusCode === 409;
    }
    testAssert(
      staleBlocked && deleteCalls.length === 0,
      "Failed image replacement (409 conflict) preserves old image and does not delete it"
    );

    // Valid replacement succeeds and deletes old unreferenced job image
    await updateJobOpportunity(
      pesoAdminSession,
      legitJob.id,
      {
        title: legitJob.title,
        officeId: pesoOffice.id,
        employmentClassification: "PRIVATE",
        employerName: "San Felipe Tech Corp",
        featuredImagePublicId: jobImgB,
        featuredImageUrl: makeValidImageUrl(jobImgB),
      },
      { deleteAsset: mockDelete }
    );
    testAssert(
      deleteCalls.length === 1 && deleteCalls[0] === jobImgA,
      "Valid replacement deletes old unreferenced job image after DB persistence"
    );

    // =========================================================================
    // SECTION 3: FIND-02 — Authenticated Document Upload & Streaming Delivery
    // =========================================================================
    console.log("\n--- SECTION 3: FIND-02 Protected Document & Resolution Delivery ---");

    const cloudinaryDocsSource = fs.readFileSync(
      path.join(process.cwd(), "src/server/media/cloudinary-documents.ts"),
      "utf-8"
    );
    testAssert(
      cloudinaryDocsSource.includes('type: "authenticated"'),
      'uploadDocumentFile configures Cloudinary type: "authenticated" for new uploads'
    );

    testAssert(
      getCloudinaryRawDeliveryType(
        `https://res.cloudinary.com/${cloudName}/raw/authenticated/s--abc--/v1/doc.pdf`
      ) === "authenticated",
      "getCloudinaryRawDeliveryType detects authenticated raw assets"
    );
    testAssert(
      getCloudinaryRawDeliveryType(
        `https://res.cloudinary.com/${cloudName}/raw/upload/v1/legacy-doc.pdf`
      ) === "upload",
      "getCloudinaryRawDeliveryType preserves legacy upload raw assets"
    );
    testAssert(
      !isValidCloudinaryDocumentUrl("https://evil.example.com/payload.pdf"),
      "isValidCloudinaryDocumentUrl rejects non-Cloudinary URLs (SSRF defense)"
    );

    // Verify signed fetch URL includes expires_at and signature
    const prevCloud = process.env.CLOUDINARY_CLOUD_NAME;
    const prevKey = process.env.CLOUDINARY_API_KEY;
    const prevSecret = process.env.CLOUDINARY_API_SECRET;
    if (!prevCloud || prevCloud === "YOUR_CLOUD_NAME") {
      process.env.CLOUDINARY_CLOUD_NAME = "test-cloud";
      process.env.CLOUDINARY_API_KEY = "test-key";
      process.env.CLOUDINARY_API_SECRET = "test-secret";
    }

    const signedUrl = getSignedDocumentFetchUrl("san-felipe-lgu/documents/2026/sample.pdf", {
      storageUrl: `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/raw/authenticated/v1/sample.pdf`,
      ttlSeconds: 60,
    });
    const parsedSigned = new URL(signedUrl);
    const expiresAtParam = Number(parsedSigned.searchParams.get("expires_at") || "0");
    const nowEpoch = Math.floor(Date.now() / 1000);
    testAssert(
      parsedSigned.searchParams.get("type") === "authenticated" &&
        Boolean(parsedSigned.searchParams.get("signature")) &&
        expiresAtParam >= nowEpoch + 50 &&
        expiresAtParam <= nowEpoch + 65,
      "getSignedDocumentFetchUrl produces short-lived (60s) HMAC-signed authenticated URL"
    );

    // Test streamCloudinaryDocument with mocked fetch (verifying headers & zero Cloudinary leakage)
    const mockPdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]); // %PDF-1.4
    const mockFetch: typeof fetch = async () =>
      new Response(mockPdfBytes, {
        status: 200,
        headers: { "Content-Length": String(mockPdfBytes.byteLength) },
      });

    const inlineRes = await streamCloudinaryDocument({
      storagePublicId: "san-felipe-lgu/documents/2026/test.pdf",
      storageUrl: `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/raw/authenticated/v1/test.pdf`,
      originalFilename: "Official_Notice.pdf",
      mimeType: "application/pdf",
      disposition: "inline",
      fetchFn: mockFetch,
    });
    testAssert(
      inlineRes.status === 200 &&
        inlineRes.headers.get("content-type") === "application/pdf" &&
        (inlineRes.headers.get("content-disposition") || "").startsWith('inline; filename="Official_Notice.pdf"') &&
        inlineRes.headers.get("cache-control") === "private, no-cache, no-store, must-revalidate" &&
        inlineRes.headers.get("x-frame-options") === "SAMEORIGIN" &&
        inlineRes.headers.get("location") === null,
      "streamCloudinaryDocument (inline) streams 200 PDF with strict headers and no redirect/Cloudinary leak"
    );

    const attachRes = await streamCloudinaryDocument({
      storagePublicId: "san-felipe-lgu/documents/2026/legacy.pdf",
      storageUrl: `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/raw/upload/v1/legacy.pdf`,
      originalFilename: "Legacy_Form.pdf",
      mimeType: "application/pdf",
      disposition: "attachment",
      fetchFn: mockFetch,
    });
    testAssert(
      attachRes.status === 200 &&
        (attachRes.headers.get("content-disposition") || "").startsWith('attachment; filename="Legacy_Form.pdf"') &&
        attachRes.headers.get("x-frame-options") === "DENY",
      "streamCloudinaryDocument (attachment) streams legacy raw/upload documents with attachment disposition"
    );

    const ssrfRes = await streamCloudinaryDocument({
      storagePublicId: "san-felipe-lgu/documents/2026/bad.pdf",
      storageUrl: "http://169.254.169.254/latest/meta-data/",
      originalFilename: "bad.pdf",
      mimeType: "application/pdf",
      disposition: "inline",
      fetchFn: mockFetch,
    });
    testAssert(
      ssrfRes.status === 404,
      "streamCloudinaryDocument rejects non-Cloudinary storageUrl with 404 (SSRF blocked)"
    );

    // Live Route Handler tests with mocked global fetch
    const originalGlobalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;

    try {
      // Create DRAFT, PUBLISHED, and ARCHIVED documents
      const draftDoc = await prisma.document.create({
        data: {
          title: `Sec Draft Form ${uniqueSuffix}`,
          purpose: "DOWNLOADABLE_FORM",
          status: "DRAFT",
          officeId: activeOffice.id,
          createdById: superAdminRecord.id,
          originalFilename: "draft-form.pdf",
          storagePublicId: `san-felipe-lgu/documents/2026/draft-${uniqueSuffix}.pdf`,
          storageUrl: `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/raw/authenticated/v1/draft-${uniqueSuffix}.pdf`,
          resourceType: "raw",
          format: "pdf",
          mimeType: "application/pdf",
          bytes: 8,
        },
      });
      createdDocIds.push(draftDoc.id);

      const pubDoc = await prisma.document.create({
        data: {
          title: `Sec Published Form ${uniqueSuffix}`,
          purpose: "DOWNLOADABLE_FORM",
          status: "PUBLISHED",
          officeId: activeOffice.id,
          createdById: superAdminRecord.id,
          originalFilename: "published-form.pdf",
          storagePublicId: `san-felipe-lgu/documents/2026/pub-${uniqueSuffix}.pdf`,
          storageUrl: `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/raw/authenticated/v1/pub-${uniqueSuffix}.pdf`,
          resourceType: "raw",
          format: "pdf",
          mimeType: "application/pdf",
          bytes: 8,
          publishedAt: new Date(),
        },
      });
      createdDocIds.push(pubDoc.id);

      const draftView = await getDocViewRoute(
        new Request(`http://localhost/documents/${draftDoc.id}/view`),
        { params: Promise.resolve({ id: draftDoc.id }) }
      );
      const draftDl = await getDocDownloadRoute(
        new Request(`http://localhost/documents/${draftDoc.id}/download`),
        { params: Promise.resolve({ id: draftDoc.id }) }
      );
      testAssert(
        draftView.status === 404 && draftDl.status === 404,
        "DRAFT document rejected with 404 on both /view and /download"
      );

      const pubView = await getDocViewRoute(
        new Request(`http://localhost/documents/${pubDoc.id}/view`),
        { params: Promise.resolve({ id: pubDoc.id }) }
      );
      const pubDl = await getDocDownloadRoute(
        new Request(`http://localhost/documents/${pubDoc.id}/download`),
        { params: Promise.resolve({ id: pubDoc.id }) }
      );
      testAssert(
        pubView.status === 200 &&
          pubView.headers.get("location") === null &&
          pubDl.status === 200 &&
          (pubDl.headers.get("content-disposition") || "").startsWith("attachment;"),
        "PUBLISHED document streams 200 inline/attachment without exposing Cloudinary redirect"
      );

      // Archive the previously published document -> immediately inaccessible (404)
      await prisma.document.update({
        where: { id: pubDoc.id },
        data: { status: "ARCHIVED", archivedAt: new Date() },
      });
      const archivedView = await getDocViewRoute(
        new Request(`http://localhost/documents/${pubDoc.id}/view`),
        { params: Promise.resolve({ id: pubDoc.id }) }
      );
      const archivedDl = await getDocDownloadRoute(
        new Request(`http://localhost/documents/${pubDoc.id}/download`),
        { params: Promise.resolve({ id: pubDoc.id }) }
      );
      testAssert(
        archivedView.status === 404 && archivedDl.status === 404,
        "ARCHIVED document immediately returns 404 on both /view and /download"
      );

      // SB Resolution lifecycle tests: DRAFT -> PUBLISHED -> UNPUBLISHED (DRAFT) -> ARCHIVED
      const sbRes = await prisma.sangguniangBayanResolution.create({
        data: {
          resolutionNumber: `RES-SEC-${uniqueSuffix}`,
          title: `Security Test Resolution ${uniqueSuffix}`,
          year: 2026,
          adoptedAt: new Date("2026-01-15"),
          status: "DRAFT",
          officeId: sbOffice.id,
          createdById: superAdminRecord.id,
          originalFilename: "sb-res-test.pdf",
          storagePublicId: `san-felipe-lgu/resolutions/2026/res-${uniqueSuffix}.pdf`,
          storageUrl: `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/raw/authenticated/v1/res-${uniqueSuffix}.pdf`,
          resourceType: "raw",
          format: "pdf",
          mimeType: "application/pdf",
          bytes: 8,
        },
      });
      createdResIds.push(sbRes.id);

      const resDraftView = await getResViewRoute(
        new Request(`http://localhost/resolutions/${sbRes.id}/view`),
        { params: Promise.resolve({ id: sbRes.id }) }
      );
      testAssert(resDraftView.status === 404, "DRAFT SB Resolution returns 404 on /resolutions/[id]/view");

      await prisma.sangguniangBayanResolution.update({
        where: { id: sbRes.id },
        data: { status: "PUBLISHED", publishedAt: new Date() },
      });
      const resPubView = await getResViewRoute(
        new Request(`http://localhost/resolutions/${sbRes.id}/view`),
        { params: Promise.resolve({ id: sbRes.id }) }
      );
      const resPubDl = await getResDownloadRoute(
        new Request(`http://localhost/resolutions/${sbRes.id}/download`),
        { params: Promise.resolve({ id: sbRes.id }) }
      );
      testAssert(
        resPubView.status === 200 && resPubDl.status === 200,
        "PUBLISHED SB Resolution streams 200 on /view and /download"
      );

      // Unpublish back to DRAFT -> immediately 404
      await prisma.sangguniangBayanResolution.update({
        where: { id: sbRes.id },
        data: { status: "DRAFT", publishedAt: null },
      });
      const resUnpubView = await getResViewRoute(
        new Request(`http://localhost/resolutions/${sbRes.id}/view`),
        { params: Promise.resolve({ id: sbRes.id }) }
      );
      testAssert(resUnpubView.status === 404, "Unpublished SB Resolution immediately returns 404");

      // Archive -> 404
      await prisma.sangguniangBayanResolution.update({
        where: { id: sbRes.id },
        data: { status: "ARCHIVED", archivedAt: new Date() },
      });
      const resArchDl = await getResDownloadRoute(
        new Request(`http://localhost/resolutions/${sbRes.id}/download`),
        { params: Promise.resolve({ id: sbRes.id }) }
      );
      testAssert(resArchDl.status === 404, "ARCHIVED SB Resolution returns 404 on /download");

      // Job Attachment route (/jobs/[id]/attachment/download)
      const jobAttachDoc = await prisma.document.create({
        data: {
          title: `Sec Job Attachment ${uniqueSuffix}`,
          purpose: "JOB_ATTACHMENT",
          status: "PUBLISHED",
          officeId: pesoOffice.id,
          createdById: superAdminRecord.id,
          originalFilename: "job-attachment.pdf",
          storagePublicId: `san-felipe-lgu/documents/2026/job-att-${uniqueSuffix}.pdf`,
          storageUrl: `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/raw/authenticated/v1/job-att-${uniqueSuffix}.pdf`,
          resourceType: "raw",
          format: "pdf",
          mimeType: "application/pdf",
          bytes: 8,
          publishedAt: new Date(),
        },
      });
      createdDocIds.push(jobAttachDoc.id);

      await prisma.jobOpportunity.update({
        where: { id: legitJob.id },
        data: { status: "PUBLISHED", publishedAt: new Date(), attachmentDocumentId: jobAttachDoc.id },
      });

      const jobAttRes = await getJobAttachmentRoute(
        new Request(`http://localhost/jobs/${legitJob.id}/attachment/download`),
        { params: Promise.resolve({ id: legitJob.id }) }
      );
      testAssert(
        jobAttRes.status === 200 &&
          (jobAttRes.headers.get("content-disposition") || "").startsWith("attachment;"),
        "PUBLISHED job with PUBLISHED attachment streams 200 via /jobs/[id]/attachment/download"
      );

      // Generic /documents/[id]/download still blocks JOB_ATTACHMENT
      const jobAttGeneric = await getDocDownloadRoute(
        new Request(`http://localhost/documents/${jobAttachDoc.id}/download`),
        { params: Promise.resolve({ id: jobAttachDoc.id }) }
      );
      testAssert(
        jobAttGeneric.status === 404,
        "Generic /documents/[id]/download still rejects JOB_ATTACHMENT with 404"
      );

      // Archiving job immediately blocks /jobs/[id]/attachment/download
      await prisma.jobOpportunity.update({
        where: { id: legitJob.id },
        data: { status: "ARCHIVED", archivedAt: new Date() },
      });
      const archivedJobAtt = await getJobAttachmentRoute(
        new Request(`http://localhost/jobs/${legitJob.id}/attachment/download`),
        { params: Promise.resolve({ id: legitJob.id }) }
      );
      testAssert(
        archivedJobAtt.status === 404,
        "ARCHIVED job attachment returns 404 on /jobs/[id]/attachment/download"
      );

      // Unauthenticated requests to CMS admin streaming routes return 401
      const unauthAdminDoc = await getAdminDocViewRoute(
        new Request(`http://localhost/api/admin/documents/${draftDoc.id}/view`),
        { params: Promise.resolve({ id: draftDoc.id }) }
      );
      const unauthAdminRes = await getAdminResViewRoute(
        new Request(`http://localhost/api/admin/resolutions/${sbRes.id}/view`),
        { params: Promise.resolve({ id: sbRes.id }) }
      );
      testAssert(
        unauthAdminDoc.status === 401 && unauthAdminRes.status === 401,
        "Unauthenticated requests to /api/admin/documents and /api/admin/resolutions return 401"
      );

      // =========================================================================
      // SECTION 4: Final Review Fixes — Timeout, Redirect, CMS URL Cleanup, GAD
      // =========================================================================
      console.log("\n--- SECTION 4: Final Review Fixes (Timeout, Redirect, CMS URLs, GAD) ---");

      testAssert(
        UPSTREAM_DOCUMENT_FETCH_TIMEOUT_MS === 15_000,
        "Upstream Cloudinary streaming timeout defaults to 15,000 ms"
      );

      // Verify fetch receives redirect: "error" and an AbortSignal
      let capturedInit: RequestInit | undefined;
      await streamCloudinaryDocument({
        storagePublicId: "san-felipe-lgu/documents/2026/check-opts.pdf",
        storageUrl: `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/raw/authenticated/v1/check-opts.pdf`,
        originalFilename: "check-opts.pdf",
        mimeType: "application/pdf",
        disposition: "inline",
        fetchFn: async (_input, init) => {
          capturedInit = init;
          return new Response(mockPdfBytes, { status: 200 });
        },
      });
      testAssert(
        capturedInit?.redirect === "error" && capturedInit?.signal instanceof AbortSignal,
        'streamCloudinaryDocument enforces redirect: "error" and AbortSignal.timeout'
      );

      // Timeout handling -> 504 with safe generic message
      const timeoutRes = await streamCloudinaryDocument({
        storagePublicId: "san-felipe-lgu/documents/2026/timeout.pdf",
        storageUrl: `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/raw/authenticated/v1/timeout.pdf`,
        originalFilename: "timeout.pdf",
        mimeType: "application/pdf",
        disposition: "inline",
        timeoutMs: 25,
        fetchFn: async (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            const keepAlive = setTimeout(() => reject(new Error("fallback")), 2000);
            init?.signal?.addEventListener("abort", () => {
              clearTimeout(keepAlive);
              const err = new Error("The operation was aborted due to timeout");
              err.name = "TimeoutError";
              reject(err);
            });
          }),
      });
      const timeoutBody = await timeoutRes.text();
      testAssert(
        timeoutRes.status === 504 &&
          timeoutBody === "Document retrieval timed out. Please try again." &&
          !timeoutBody.includes("cloudinary"),
        "Upstream timeout returns 504 with safe generic message"
      );

      // Redirect error handling -> 502 with safe generic message
      const redirectErrRes = await streamCloudinaryDocument({
        storagePublicId: "san-felipe-lgu/documents/2026/redir.pdf",
        storageUrl: `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/raw/authenticated/v1/redir.pdf`,
        originalFilename: "redir.pdf",
        mimeType: "application/pdf",
        disposition: "inline",
        fetchFn: async () => {
          throw new TypeError("unexpected redirect");
        },
      });
      const redirectBody = await redirectErrRes.text();
      testAssert(
        redirectErrRes.status === 502 &&
          redirectBody === "Failed to retrieve document from storage." &&
          !redirectBody.includes("unexpected redirect"),
        "Unexpected upstream redirect fails safely with 502 and generic message"
      );

      // CMS Document responses omit raw storageUrl
      const adminDocList = await getAdminDocumentsList(superAdminSession, { page: 1, pageSize: 5 });
      const adminDocSingle = await getAdminDocumentById(superAdminSession, draftDoc.id);
      testAssert(
        adminDocList.documents.every((d) => !("storageUrl" in d)) &&
          !("storageUrl" in adminDocSingle),
        "getAdminDocumentsList and getAdminDocumentById do not serialize raw storageUrl"
      );

      // CMS ServicePage response omits raw storageUrl on attached documents
      const adminCharterPage = await getAdminServicePage(superAdminSession, "citizens-charter");
      testAssert(
        !adminCharterPage.charterDocument || !("storageUrl" in adminCharterPage.charterDocument),
        "getAdminServicePage does not serialize raw storageUrl on charterDocument"
      );

      // Verify admin/services/[serviceKey]/edit/page.tsx and actions.ts do not serialize storageUrl/getDocumentDownloadUrl
      const editServicePageSrc = fs.readFileSync(
        path.join(process.cwd(), "src/app/(cms)/admin/services/[serviceKey]/edit/page.tsx"),
        "utf-8"
      );
      const serviceActionsSrc = fs.readFileSync(
        path.join(process.cwd(), "src/app/(cms)/admin/services/actions.ts"),
        "utf-8"
      );
      testAssert(
        !editServicePageSrc.includes("storageUrl") &&
          !editServicePageSrc.includes("getDocumentDownloadUrl") &&
          !serviceActionsSrc.includes("storageUrl"),
        "CMS service edit page and actions do not serialize raw storageUrl or getDocumentDownloadUrl"
      );

      // GAD draft document preview uses authenticated CMS route and enforces authorization
      const adminGadPageSrc = fs.readFileSync(
        path.join(process.cwd(), "src/app/(cms)/admin/gad/page.tsx"),
        "utf-8"
      );
      testAssert(
        adminGadPageSrc.includes("`/api/admin/documents/${doc.id}/view`") &&
          !adminGadPageSrc.includes("`/documents/${doc.id}/view`"),
        "CMS GAD page uses authenticated /api/admin/documents/[id]/view route for previews"
      );

      const authorizedDraftDelivery = await getAdminDocumentForDelivery(
        superAdminSession,
        draftDoc.id
      );
      testAssert(
        authorizedDraftDelivery.id === draftDoc.id && Boolean(authorizedDraftDelivery.storageUrl),
        "Authorized Super Admin can preview DRAFT document via getAdminDocumentForDelivery"
      );

      let unauthorizedDraftDenied = false;
      try {
        await getAdminDocumentForDelivery(pesoAdminSession, draftDoc.id);
      } catch (err) {
        unauthorizedDraftDenied = err instanceof DocumentError && err.statusCode === 403;
      }
      testAssert(
        unauthorizedDraftDenied,
        "Unauthorized PESO Admin (lacking documents.view) is denied DRAFT document preview (403)"
      );

      // =========================================================================
      // SECTION 5: Account Creation Role Safeguard (Scope B)
      // =========================================================================
      console.log("\n--- SECTION 5: Account Creation Explicit Role Selection Safeguard ---");

      const userFormSrc = fs.readFileSync(
        path.join(process.cwd(), "src/components/admin/user-form.tsx"),
        "utf-8"
      );
      const userActionsSrc = fs.readFileSync(
        path.join(process.cwd(), "src/app/(cms)/admin/users/actions.ts"),
        "utf-8"
      );

      testAssert(
        userFormSrc.includes('mode === "create" ? "" : (initialData?.roleId ?? roles[0]?.id ?? "")') &&
          userFormSrc.includes("Select an account role...") &&
          userFormSrc.includes("Please select an account role before creating the account."),
        "UserForm requires explicit role selection on create (no implicit Super Admin default) while preserving edit mode"
      );

      testAssert(
        userActionsSrc.includes("Role selection is required. Please explicitly choose an account role."),
        "createUserAction rejects missing/empty roleId on server instead of silently provisioning Super Admin"
      );

      const emptyRoleParse = createUserSchema.safeParse({
        name: "Test Account",
        email: "role-check@sanfelipe.gov.ph",
        password: "StrongPassword123!",
        roleId: "",
      });
      testAssert(
        !emptyRoleParse.success,
        "createUserSchema rejects empty string roleId"
      );

      // =========================================================================
      // SECTION 6: Tourism Content Manager Extended News & Journal Access
      // =========================================================================
      console.log("\n--- SECTION 6: Tourism Content Manager News & Journal Access + Boundaries ---");

      const tourismNewsSession: import("../src/server/auth/session").SessionUser = {
        id: superAdminRecord.id,
        name: "Test Tourism Manager",
        email: "tourism-sec-test@sanfelipe.gov.ph",
        status: "ACTIVE",
        officeId: null,
        office: null,
        roleId: "role-tourism-test",
        role: {
          id: "role-tourism-test",
          name: "Tourism Content Manager",
          slug: "tourism-content-manager",
          isSystemScope: false,
        },
        isSystemScope: false,
        permissions: [
          "tourism.view",
          "tourism.create",
          "tourism.update",
          "tourism.publish",
          "tourism.archive",
          "tourism.delete",
          "posts.view",
          "posts.create",
          "posts.update",
          "posts.publish",
          "posts.archive",
          "posts.delete",
        ],
        sessionId: "test-sec-tourism",
      };

      const tourismNavIds = getVisibleNavSections(tourismNewsSession).flatMap((s) =>
        s.items.map((i) => i.id)
      );
      testAssert(
        tourismNavIds.length === 3 &&
          tourismNavIds.includes("dashboard") &&
          tourismNavIds.includes("tourism") &&
          tourismNavIds.includes("news") &&
          !tourismNavIds.includes("gad-corner") &&
          !tourismNavIds.includes("documents") &&
          !tourismNavIds.includes("users") &&
          !tourismNavIds.includes("roles") &&
          !tourismNavIds.includes("audit-logs"),
        "Tourism Content Manager sidebar exposes ONLY Dashboard, Tourism, and News & Advisories (unrelated modules hidden)"
      );

      // Tourism CAN create a municipal News entry; forged officeId is ignored -> stored with officeId = null
      const tourismNewsImg = `san-felipe-lgu/news/2026/tourism-news-${uniqueSuffix}`;
      const tourismCreatedNews = await createNewsArticle(tourismNewsSession, {
        title: `Tourism Municipal News ${uniqueSuffix}`,
        excerpt: "Official municipal festival and tourism news announcement.",
        body: "<p>Full details of the San Felipe coastal festival and public schedule.</p>",
        type: "news",
        category: "GENERAL",
        officeId: activeOffice.id, // Forged officeId must be ignored
        featuredImagePublicId: tourismNewsImg,
        featuredImageUrl: makeValidImageUrl(tourismNewsImg),
        featuredImageAlt: "San Felipe festival banner",
      });
      createdNewsIds.push(tourismCreatedNews.id);
      testAssert(
        tourismCreatedNews.officeId === null && tourismCreatedNews.status === "DRAFT",
        "Tourism creates municipal News draft with officeId = null (forged officeId ignored)"
      );

      // Tourism CAN view, edit, publish, archive, remove image, and delete its municipal News entry
      const tourismNewsList = await getAdminNewsList(tourismNewsSession, {
        officeId: activeOffice.id, // Forged filter must be ignored
      });
      testAssert(
        tourismNewsList.articles.some((a) => a.id === tourismCreatedNews.id) &&
          tourismNewsList.articles.every((a) => a.officeId === null),
        "Tourism getAdminNewsList returns municipal news only (forged officeId filter ignored)"
      );

      const tourismFetchedNews = await getAdminNewsById(tourismNewsSession, tourismCreatedNews.id);
      testAssert(
        tourismFetchedNews.id === tourismCreatedNews.id,
        "Tourism can read municipal News article by ID"
      );

      const tourismUpdatedNews = await updateNewsArticle(tourismNewsSession, tourismCreatedNews.id, {
        title: `Tourism Municipal News Updated ${uniqueSuffix}`,
        excerpt: "Updated official municipal festival and tourism news announcement.",
        body: "<p>Updated full details of the San Felipe coastal festival and public schedule.</p>",
        type: "announcement",
        category: "GENERAL",
        featuredImagePublicId: tourismNewsImg,
        featuredImageUrl: makeValidImageUrl(tourismNewsImg),
        featuredImageAlt: "Updated festival banner",
      });
      testAssert(
        tourismUpdatedNews.title.includes("Updated"),
        "Tourism can edit municipal News article"
      );

      const tourismPublishedNews = await publishNewsArticle(tourismNewsSession, tourismCreatedNews.id);
      testAssert(
        tourismPublishedNews.status === "PUBLISHED",
        "Tourism can publish municipal News article"
      );

      const publicNewsRes = await getPublicPublishedNews({ page: 1, pageSize: 5 });
      testAssert(
        Array.isArray(publicNewsRes.articles),
        "Public /news remains publicly readable"
      );

      const tourismArchivedNews = await archiveNewsArticle(tourismNewsSession, tourismCreatedNews.id);
      testAssert(
        tourismArchivedNews.status === "ARCHIVED",
        "Tourism can archive municipal News article"
      );

      const tourismRemovedImg = await removeNewsFeaturedImage(tourismNewsSession, tourismCreatedNews.id);
      testAssert(
        tourismRemovedImg.success === true,
        "Tourism can remove News featured image"
      );

      const tourismDeletedNews = await deleteNewsArticle(tourismNewsSession, tourismCreatedNews.id);
      testAssert(
        tourismDeletedNews.success === true,
        "Tourism can delete municipal News article"
      );

      // Office-bound News article (officeId !== null) MUST remain blocked for Tourism
      const officeBoundNews = await prisma.newsArticle.create({
        data: {
          slug: `office-bound-news-${uniqueSuffix}`,
          title: `Office-Bound News ${uniqueSuffix}`,
          excerpt: "Office-scoped news article that Tourism must not access.",
          body: "<p>Confidential office draft.</p>",
          type: "news",
          category: "GENERAL",
          status: "DRAFT",
          officeId: activeOffice.id,
          createdById: superAdminRecord.id,
        },
      });
      createdNewsIds.push(officeBoundNews.id);

      const expectNews403 = async (label: string, fn: () => Promise<unknown>) => {
        let blocked403 = false;
        try {
          await fn();
        } catch (err) {
          blocked403 = err instanceof NewsError && err.statusCode === 403;
        }
        testAssert(blocked403, label);
      };

      await expectNews403(
        "Tourism cannot read office-bound News article belonging to another office (403)",
        () => getAdminNewsById(tourismNewsSession, officeBoundNews.id)
      );
      await expectNews403(
        "Tourism cannot update office-bound News article (403)",
        () =>
          updateNewsArticle(tourismNewsSession, officeBoundNews.id, {
            title: "Forged Cross-Office News Update",
            excerpt: "Unauthorized cross-office news update attempt.",
            body: "<p>Blocked.</p>",
            type: "news",
            category: "GENERAL",
          })
      );
      await expectNews403(
        "Tourism cannot delete office-bound News article (403)",
        () => deleteNewsArticle(tourismNewsSession, officeBoundNews.id)
      );

      // GAD News category isolation (officeId = null, category = GENDER AND DEVELOPMENT (GAD))
      const municipalGadNews = await createNewsArticle(superAdminSession, {
        title: `Municipal GAD Advisory ${uniqueSuffix}`,
        excerpt: "Official Gender and Development program update.",
        body: "<p>Confidential GAD Corner draft content.</p>",
        type: "announcement",
        category: "GENDER AND DEVELOPMENT (GAD)",
      });
      createdNewsIds.push(municipalGadNews.id);

      const tourismListCheckGad = await getAdminNewsList(tourismNewsSession, { page: 1, pageSize: 50 });
      const tourismGadFilterCheck = await getAdminNewsList(tourismNewsSession, {
        category: "GENDER AND DEVELOPMENT (GAD)",
      });
      testAssert(
        !tourismListCheckGad.articles.some((a) => a.id === municipalGadNews.id) &&
          tourismGadFilterCheck.articles.length === 0,
        "Tourism getAdminNewsList excludes GAD News articles (even with explicit GAD category filter)"
      );

      await expectNews403(
        "Tourism cannot read existing GAD News article by ID (403)",
        () => getAdminNewsById(tourismNewsSession, municipalGadNews.id)
      );
      await expectNews403(
        "Tourism cannot create GAD News article (403)",
        () =>
          createNewsArticle(tourismNewsSession, {
            title: "Forged Tourism GAD Article",
            excerpt: "Unauthorized GAD creation attempt by tourism user.",
            body: "<p>Blocked GAD content.</p>",
            type: "news",
            category: "GENDER AND DEVELOPMENT (GAD)",
          })
      );
      await expectNews403(
        "Tourism cannot create GAD News with lowercase/padded category forgery (403)",
        () =>
          createNewsArticle(tourismNewsSession, {
            title: "Forged Lowercase GAD Article",
            excerpt: "Unauthorized GAD creation attempt with case bypass.",
            body: "<p>Blocked GAD content.</p>",
            type: "news",
            category: "  gender and development (gad)  ",
          })
      );
      await expectNews403(
        "Tourism cannot edit existing GAD News article (403)",
        () =>
          updateNewsArticle(tourismNewsSession, municipalGadNews.id, {
            title: "Forged GAD Edit",
            excerpt: "Unauthorized GAD edit attempt.",
            body: "<p>Blocked.</p>",
            type: "news",
            category: "GENERAL",
          })
      );
      await expectNews403(
        "Tourism cannot recategorize a normal News article into GAD (403)",
        () =>
          updateNewsArticle(tourismNewsSession, victimNews.id, {
            title: victimNews.title,
            excerpt: victimNews.excerpt,
            body: victimNews.body,
            type: "news",
            category: "GENDER AND DEVELOPMENT (GAD)",
          })
      );
      await expectNews403(
        "Tourism cannot publish GAD News article (403)",
        () => publishNewsArticle(tourismNewsSession, municipalGadNews.id)
      );
      await expectNews403(
        "Tourism cannot archive GAD News article (403)",
        () => archiveNewsArticle(tourismNewsSession, municipalGadNews.id)
      );
      await expectNews403(
        "Tourism cannot delete GAD News article (403)",
        () => deleteNewsArticle(tourismNewsSession, municipalGadNews.id)
      );
      await expectNews403(
        "Tourism cannot remove GAD News featured image (403)",
        () => removeNewsFeaturedImage(tourismNewsSession, municipalGadNews.id)
      );

      // Super Admin retains full access to GAD News
      const saGadFetched = await getAdminNewsById(superAdminSession, municipalGadNews.id);
      testAssert(
        saGadFetched.id === municipalGadNews.id &&
          saGadFetched.category === "GENDER AND DEVELOPMENT (GAD)",
        "Super Admin retains full access to GAD News articles"
      );

      // Control checks: Super Admin & News-authorized office roles retain intended access,
      // and ordinary office-scoped staff still cannot bypass office boundaries
      const superAdminNewsList = await getAdminNewsList(superAdminSession, { page: 1, pageSize: 5 });
      const newsAuthorSession: import("../src/server/auth/session").SessionUser = {
        ...tourismNewsSession,
        officeId: activeOffice.id,
        office: {
          id: activeOffice.id,
          name: activeOffice.name,
          shortName: activeOffice.shortName,
          slug: activeOffice.slug,
        },
        role: {
          id: "role-staff-test",
          name: "Staff",
          slug: "staff",
          isSystemScope: false,
        },
        permissions: ["posts.view"],
      };
      const staffNewsList = await getAdminNewsList(newsAuthorSession, { page: 1, pageSize: 5 });
      testAssert(
        Array.isArray(superAdminNewsList.articles) && Array.isArray(staffNewsList.articles),
        "Super Admin and News-authorized office roles retain intended News access"
      );

      // Mayor profile image verification
      const newMayorImgPath = path.join(process.cwd(), "public/images/new_image_mayor1.JPG");
      const origMayorImgPath = path.join(process.cwd(), "public/images/Hon. Reinhard E. Jeresano.jpg");
      testAssert(
        fs.existsSync(newMayorImgPath) &&
          fs.existsSync(origMayorImgPath) &&
          MUNICIPAL_OFFICIALS_DATA.executive.mayor.portrait.src === "/images/new_image_mayor1.JPG" &&
          ASSETS.officials.mayor.src === "/images/new_image_mayor1.JPG",
        "Mayor profile image updated to /images/new_image_mayor1.JPG while preserving original file"
      );
    } finally {
      globalThis.fetch = originalGlobalFetch;
      if (prevCloud !== undefined) process.env.CLOUDINARY_CLOUD_NAME = prevCloud;
      if (prevKey !== undefined) process.env.CLOUDINARY_API_KEY = prevKey;
      if (prevSecret !== undefined) process.env.CLOUDINARY_API_SECRET = prevSecret;
    }
  } finally {
    // Clean up all test fixtures
    for (const id of createdJobIds) {
      await prisma.jobOpportunity.delete({ where: { id } }).catch(() => {});
    }
    for (const id of createdNewsIds) {
      await deleteNewsArticle(superAdminSession, id).catch(() => {});
    }
    for (const id of createdTourismIds) {
      await deleteTourismEntry(superAdminSession, id).catch(() => {});
    }
    for (const id of createdDocIds) {
      await prisma.document.delete({ where: { id } }).catch(() => {});
    }
    for (const id of createdResIds) {
      await prisma.sangguniangBayanResolution.delete({ where: { id } }).catch(() => {});
    }
  }

  console.log("\n=====================================================================");
  console.log(`PHASE 1 SECURITY REMEDIATION SUMMARY: ${passed} passed, ${failed} failed`);
  console.log("=====================================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

runPhase1SecurityRemediationTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("FATAL TEST ERROR:", err);
    process.exit(1);
  });
