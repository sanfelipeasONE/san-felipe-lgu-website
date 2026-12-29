/**
 * Phase 2 Security Remediation Regression Test Suite (FIND-03 through FIND-10)
 *
 * Verifies:
 *   - FIND-03: Production CSP removes 'unsafe-eval' while preserving dev mode
 *   - FIND-04: Non-breaking dependency patches preserve Next.js, React, Zod v3, Prisma v6
 *   - FIND-05: Trusted IP extraction, bounded RateLimiter Map, anti-lockout layering,
 *              and bounded PostgreSQL-backed rate-limit persistence
 *   - FIND-06: Image magic-byte & extension validation before Cloudinary upload
 *   - FIND-07: Removal of unused generateCloudinaryUploadSignature() fallback secret
 *   - FIND-08: CMS Server Actions never return raw unexpected error messages
 *   - FIND-09: Fail-closed production Origin/Host validation
 *   - FIND-10: Cloudinary hostname/cloud-name restrictions in CSP and next/image
 */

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

import fs from "node:fs";
import path from "node:path";

let passed = 0;
let failed = 0;

function assert(condition: boolean, label: string, detail?: string): void {
  if (condition) {
    console.log(`  ✓ PASS: ${label}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${label}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

async function runTests(): Promise<void> {
  const { prisma } = await import("../src/server/db/client");
  const { AUDIT_ACTIONS } = await import("../src/server/audit/constants");
  const { AUTH_CONFIG } = await import("../src/server/auth/config");
  const {
    extractClientIpFromHeaders,
    isAllowedRequestOrigin,
    isValidIpLiteral,
    normalizeIpLiteral,
  } = await import("../src/server/auth/request-context");
  const {
    RateLimiter,
    RATE_LIMIT_MAX_STORE_ENTRIES,
    DB_RATE_LIMIT_MAX_SCAN,
    checkPersistedLoginRateLimit,
  } = await import("../src/server/auth/rate-limit");
  const {
    detectImageFormatFromBuffer,
    validateImageFile,
    uploadFeaturedImage,
    generateCloudinaryUploadSignature,
  } = await import("../src/server/media/cloudinary");
  const { updateOfficeAction } = await import(
    "../src/app/(cms)/admin/offices/actions"
  );
  const {
    updateRoleAction,
    updateRolePermissionsAction,
  } = await import("../src/app/(cms)/admin/roles/actions");
  const {
    updateUserAction,
    setUserStatusAction,
    resetUserPasswordAction,
    deleteUserAction,
  } = await import("../src/app/(cms)/admin/users/actions");
  console.log("=====================================================================");
  console.log("PHASE 2 SECURITY REMEDIATION TEST SUITE (FIND-03 through FIND-10)");
  console.log("=====================================================================\n");

  const createdAuditIds: string[] = [];

  try {
    // =========================================================================
    // SECTION 1: FIND-03 & FIND-10 — Production CSP & Cloudinary Host Scoping
    // =========================================================================
    console.log("--- SECTION 1: FIND-03 & FIND-10 (CSP & Cloudinary Scoping) ---");

    const prevNodeEnv = process.env.NODE_ENV;
    const nextConfigMod = await import("../next.config");
    const nextConfig = nextConfigMod.default;

    // Production headers
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    const prodRules = await nextConfig.headers!();
    const prodMainRule = prodRules.find((r) =>
      r.headers.some((h) => h.key === "Content-Security-Policy" && h.value.includes("script-src"))
    );
    const prodCsp =
      prodMainRule?.headers.find((h) => h.key === "Content-Security-Policy")?.value ?? "";

    assert(prodCsp.length > 0, "Production main CSP header is present");
    assert(
      !prodCsp.includes("'unsafe-eval'"),
      "Production CSP omits 'unsafe-eval' (FIND-03)"
    );
    assert(
      prodCsp.includes("script-src 'self' 'unsafe-inline'"),
      "Production CSP preserves 'unsafe-inline' for Next.js 16 App Router/PPR hydration"
    );
    assert(
      prodCsp.includes("frame-src 'self';") && !prodCsp.includes("frame-src 'self' https://res.cloudinary.com"),
      "CSP frame-src restricts framing to 'self' only (FIND-10)"
    );
    assert(
      !prodCsp.includes("connect-src 'self' https://res.cloudinary.com"),
      "CSP connect-src removes broad res.cloudinary.com (FIND-10)"
    );

    const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
    if (cloudName && /^[a-zA-Z0-9_-]+$/.test(cloudName)) {
      assert(
        prodCsp.includes(`https://res.cloudinary.com/${cloudName}/`),
        `CSP img-src scopes res.cloudinary.com to configured cloud name (${cloudName})`
      );
      const remotePatterns = nextConfig.images?.remotePatterns ?? [];
      assert(
        remotePatterns.some(
          (p) =>
            p.hostname === "res.cloudinary.com" &&
            p.pathname === `/${cloudName}/**`
        ),
        "next/image remotePatterns scopes res.cloudinary.com pathname to configured cloud name"
      );
    } else {
      assert(
        prodCsp.includes("https://res.cloudinary.com"),
        "CSP img-src falls back safely to res.cloudinary.com when CLOUDINARY_CLOUD_NAME is unset"
      );
    }

    // Missing and invalid CLOUDINARY_CLOUD_NAME in production must FAIL CLOSED (FIND-10)
    const savedCloudName = process.env.CLOUDINARY_CLOUD_NAME;
    try {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";

      delete process.env.CLOUDINARY_CLOUD_NAME;
      const missingCloudRules = await nextConfig.headers!();
      const missingCloudCsp =
        missingCloudRules
          .find((r) => r.headers.some((h) => h.key === "Content-Security-Policy" && h.value.includes("script-src")))
          ?.headers.find((h) => h.key === "Content-Security-Policy")?.value ?? "";
      assert(
        !missingCloudCsp.includes("res.cloudinary.com"),
        "Production CSP fails closed (omits res.cloudinary.com) when CLOUDINARY_CLOUD_NAME is missing"
      );

      process.env.CLOUDINARY_CLOUD_NAME = "bad/cloud;inject";
      const invalidCloudRules = await nextConfig.headers!();
      const invalidCloudCsp =
        invalidCloudRules
          .find((r) => r.headers.some((h) => h.key === "Content-Security-Policy" && h.value.includes("script-src")))
          ?.headers.find((h) => h.key === "Content-Security-Policy")?.value ?? "";
      assert(
        !invalidCloudCsp.includes("res.cloudinary.com"),
        "Production CSP fails closed (omits res.cloudinary.com) when CLOUDINARY_CLOUD_NAME is invalid"
      );

      // Development still permits res.cloudinary.com when CLOUDINARY_CLOUD_NAME is unset
      (process.env as Record<string, string | undefined>).NODE_ENV = "development";
      delete process.env.CLOUDINARY_CLOUD_NAME;
      const devMissingCloudRules = await nextConfig.headers!();
      const devMissingCloudCsp =
        devMissingCloudRules
          .find((r) => r.headers.some((h) => h.key === "Content-Security-Policy" && h.value.includes("script-src")))
          ?.headers.find((h) => h.key === "Content-Security-Policy")?.value ?? "";
      assert(
        devMissingCloudCsp.includes("https://res.cloudinary.com"),
        "Development CSP keeps res.cloudinary.com fallback when CLOUDINARY_CLOUD_NAME is unset"
      );
    } finally {
      if (savedCloudName !== undefined) {
        process.env.CLOUDINARY_CLOUD_NAME = savedCloudName;
      } else {
        delete process.env.CLOUDINARY_CLOUD_NAME;
      }
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
    }

    // Development headers
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";
    const devRules = await nextConfig.headers!();
    const devMainRule = devRules.find((r) =>
      r.headers.some((h) => h.key === "Content-Security-Policy" && h.value.includes("script-src"))
    );
    const devCsp =
      devMainRule?.headers.find((h) => h.key === "Content-Security-Policy")?.value ?? "";
    assert(
      devCsp.includes("'unsafe-eval'"),
      "Development CSP retains 'unsafe-eval' for Next.js Fast Refresh"
    );
    (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;

    // =========================================================================
    // SECTION 2: FIND-06 & FIND-07 — Image Magic Bytes & Fallback Secret Removal
    // =========================================================================
    console.log("\n--- SECTION 2: FIND-06 & FIND-07 (Image Magic Bytes & Secret Hygiene) ---");

    const jpegBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const webpBuf = Buffer.from([
      0x52, 0x49, 0x46, 0x46, // RIFF
      0x24, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50, // WEBP
      0x56, 0x50, 0x38, 0x20,
    ]);
    const svgBuf = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    const pdfBuf = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");

    assert(detectImageFormatFromBuffer(jpegBuf) === "image/jpeg", "Detects authentic JPEG signature");
    assert(detectImageFormatFromBuffer(pngBuf) === "image/png", "Detects authentic PNG signature");
    assert(detectImageFormatFromBuffer(webpBuf) === "image/webp", "Detects authentic WebP signature");
    assert(detectImageFormatFromBuffer(svgBuf) === null, "Rejects SVG payload signature");
    assert(detectImageFormatFromBuffer(pdfBuf) === null, "Rejects PDF payload signature");

    assert(
      validateImageFile({ filename: "photo.jpg", size: jpegBuf.length, type: "image/jpeg", buffer: jpegBuf }).valid,
      "Accepts valid JPEG with matching extension, MIME, and magic bytes"
    );
    assert(
      validateImageFile({ filename: "banner.png", size: pngBuf.length, type: "image/png", buffer: pngBuf }).valid,
      "Accepts valid PNG with matching extension, MIME, and magic bytes"
    );
    assert(
      validateImageFile({ filename: "hero.webp", size: webpBuf.length, type: "image/webp", buffer: webpBuf }).valid,
      "Accepts valid WebP with matching extension, MIME, and magic bytes"
    );
    assert(
      !validateImageFile({ filename: "fake.jpg", size: svgBuf.length, type: "image/jpeg", buffer: svgBuf }).valid,
      "Rejects SVG disguised with .jpg extension and image/jpeg MIME"
    );
    assert(
      !validateImageFile({ filename: "mismatch.jpg", size: pngBuf.length, type: "image/jpeg", buffer: pngBuf }).valid,
      "Rejects PNG bytes declared as image/jpeg"
    );
    assert(
      !validateImageFile({ filename: "mismatch.png", size: jpegBuf.length, type: "image/jpeg", buffer: jpegBuf }).valid,
      "Rejects .png extension paired with image/jpeg MIME"
    );
    assert(
      !validateImageFile({ filename: "xss.svg", size: jpegBuf.length, type: "image/jpeg", buffer: jpegBuf }).valid,
      "Rejects disallowed .svg extension even with JPEG bytes"
    );
    assert(
      !validateImageFile({ filename: "empty.jpg", size: 0, type: "image/jpeg", buffer: Buffer.alloc(0) }).valid,
      "Rejects 0-byte empty image buffer"
    );
    assert(
      !validateImageFile({ filename: "huge.jpg", size: 11 * 1024 * 1024, type: "image/jpeg" }).valid,
      "Rejects >10 MB image file"
    );

    // Defense-in-depth inside uploadFeaturedImage rejects invalid bytes before Cloudinary network call
    let uploadRejected = false;
    try {
      await uploadFeaturedImage(svgBuf, "news");
    } catch (err) {
      uploadRejected = err instanceof Error && err.message.includes("Invalid image binary signature");
    }
    assert(
      uploadRejected,
      "uploadFeaturedImage() rejects invalid binary signature before calling Cloudinary"
    );

    // FIND-07: fallback secret removed and helper fails closed when credentials are missing
    const cloudinarySrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/server/media/cloudinary.ts"),
      "utf-8"
    );
    assert(
      !cloudinarySrc.includes("san_felipe_dev_secret") &&
        !cloudinarySrc.includes("san_felipe_dev_key") &&
        !cloudinarySrc.includes("san_felipe_dev_cloud"),
      "No hardcoded fallback Cloudinary credentials remain in cloudinary.ts (FIND-07)"
    );

    const prevSecret = process.env.CLOUDINARY_API_SECRET;
    let failedClosed = false;
    try {
      delete process.env.CLOUDINARY_API_SECRET;
      generateCloudinaryUploadSignature({ module: "news" });
    } catch (err) {
      failedClosed =
        err instanceof Error &&
        err.message.includes("Cloudinary credentials are not configured");
    } finally {
      if (prevSecret !== undefined) {
        process.env.CLOUDINARY_API_SECRET = prevSecret;
      }
    }
    assert(
      failedClosed,
      "generateCloudinaryUploadSignature() fails closed when CLOUDINARY_API_SECRET is missing (FIND-07)"
    );

    // =========================================================================
    // SECTION 3: FIND-09 — Fail-Closed Production Origin Validation
    // =========================================================================
    console.log("\n--- SECTION 3: FIND-09 (Origin/Host Validation) ---");

    assert(
      isAllowedRequestOrigin("https://www.lgusanfelipe.gov.ph", "www.lgusanfelipe.gov.ph", true) === true,
      "Production accepts matching HTTPS Origin and Host"
    );
    assert(
      isAllowedRequestOrigin("http://www.lgusanfelipe.gov.ph", "www.lgusanfelipe.gov.ph", true) === false,
      "Production REJECTS insecure HTTP Origin even when Host matches (FIND-09)"
    );
    assert(
      isAllowedRequestOrigin("http://localhost:3000", "localhost:3000", false) === true,
      "Development accepts matching HTTP localhost Origin"
    );
    assert(
      isAllowedRequestOrigin("https://evil.example.com", "www.lgusanfelipe.gov.ph", true) === false,
      "Production rejects mismatched Origin"
    );
    assert(
      isAllowedRequestOrigin(null, "www.lgusanfelipe.gov.ph", true) === false,
      "Production FAILS CLOSED when Origin header is missing"
    );
    assert(
      isAllowedRequestOrigin("https://www.lgusanfelipe.gov.ph", null, true) === false,
      "Production FAILS CLOSED when Host header is missing"
    );
    assert(
      isAllowedRequestOrigin(null, null, true) === false,
      "Production FAILS CLOSED when both Origin and Host headers are missing"
    );
    assert(
      isAllowedRequestOrigin("not-a-valid-url", "www.lgusanfelipe.gov.ph", true) === false,
      "Rejects malformed Origin URL"
    );
    assert(
      isAllowedRequestOrigin("javascript://www.lgusanfelipe.gov.ph", "www.lgusanfelipe.gov.ph", true) === false,
      "Rejects non-HTTP(S) Origin protocol"
    );
    assert(
      isAllowedRequestOrigin(null, "localhost:3000", false) === true,
      "Development/test allows missing Origin for direct server-action invocations"
    );
    assert(
      isAllowedRequestOrigin("https://evil.example.com", "localhost:3000", false) === false,
      "Development/test still rejects mismatched Origin when Origin is supplied"
    );

    // =========================================================================
    // SECTION 4: FIND-05 — Trusted IP Extraction & Rate-Limiter Hardening
    // =========================================================================
    console.log("\n--- SECTION 4: FIND-05 (IP Extraction & Rate Limiter Hardening) ---");

    assert(isValidIpLiteral("203.0.113.42"), "Valid IPv4 literal accepted");
    assert(isValidIpLiteral("2001:db8::1"), "Valid IPv6 literal accepted");
    assert(!isValidIpLiteral("999.999.999.999"), "Out-of-range IPv4 rejected");
    assert(!isValidIpLiteral("1.2.3.4; DROP TABLE"), "Injection string rejected as IP");
    assert(!isValidIpLiteral(":::::"), "Malformed IPv6 ':::::' rejected via net.isIP()");
    assert(
      !isValidIpLiteral("dead:beef:1:2:3:4:5:6:7:8:9"),
      "Over-long malformed IPv6 rejected via net.isIP()"
    );
    assert(
      normalizeIpLiteral("::ffff:203.0.113.1") === "203.0.113.1",
      "IPv4-mapped IPv6 '::ffff:203.0.113.1' accepted and normalized to '203.0.113.1'"
    );
    const mappedV6Headers = new Map<string, string>([
      ["x-forwarded-for", "1.2.3.4, ::ffff:203.0.113.55"],
    ]);
    assert(
      extractClientIpFromHeaders((k) => mappedV6Headers.get(k) ?? null) === "203.0.113.55",
      "extractClientIpFromHeaders normalizes rightmost IPv4-mapped IPv6 hop to IPv4"
    );

    const spoofedHeaders = new Map<string, string>([
      ["x-forwarded-for", "1.2.3.4, 5.6.7.8, 203.0.113.99"],
      ["x-real-ip", "9.9.9.9"],
    ]);
    assert(
      extractClientIpFromHeaders((k) => spoofedHeaders.get(k) ?? null) === "203.0.113.99",
      "Takes rightmost valid X-Forwarded-For hop (ignores spoofed leftmost IP and x-real-ip)"
    );

    const garbageXffHeaders = new Map<string, string>([
      ["x-forwarded-for", "not-an-ip, 198.51.100.77"],
    ]);
    assert(
      extractClientIpFromHeaders((k) => garbageXffHeaders.get(k) ?? null) === "198.51.100.77",
      "Filters invalid tokens in X-Forwarded-For and returns rightmost valid IP"
    );

    const realIpOnlyHeaders = new Map<string, string>([["x-real-ip", "192.0.2.15"]]);
    assert(
      extractClientIpFromHeaders((k) => realIpOnlyHeaders.get(k) ?? null) === "192.0.2.15",
      "Falls back to validated x-real-ip when x-forwarded-for is absent"
    );

    assert(
      extractClientIpFromHeaders(() => null) === "127.0.0.1",
      "Defaults to 127.0.0.1 when no proxy headers are present"
    );

    // Memory bound test
    assert(
      RATE_LIMIT_MAX_STORE_ENTRIES === 10_000,
      "Default in-memory rate-limiter cap is bounded (10,000 entries)"
    );
    const boundedLimiter = new RateLimiter(5);
    for (let i = 0; i < 12; i++) {
      boundedLimiter.recordFailure(`key:${i}`);
    }
    assert(
      boundedLimiter.size <= 5,
      `RateLimiter enforces maxEntries cap (size=${boundedLimiter.size}, max=5)`
    );

    // Rate-limit window expiration behavioral test
    const shortWindowLimiter = new RateLimiter(10, 45);
    for (let i = 0; i < AUTH_CONFIG.rateLimitMaxAttempts; i++) {
      shortWindowLimiter.recordFailure("expire-test-key");
    }
    assert(
      !shortWindowLimiter.check("expire-test-key", AUTH_CONFIG.rateLimitMaxAttempts).allowed,
      "Short-window limiter blocks immediately after threshold reached"
    );
    await new Promise((resolve) => setTimeout(resolve, 65));
    assert(
      shortWindowLimiter.check("expire-test-key", AUTH_CONFIG.rateLimitMaxAttempts).allowed,
      "Rate-limit window expiration clears expired attempts and allows subsequent check"
    );

    // Layered anti-lockout test
    const testEmail = `phase2.rl.${Date.now()}@sanfelipe.gov.ph`;
    const attackerIp = "198.51.100.201";
    const staffIp = "203.0.113.202";
    const layeredLimiter = new RateLimiter(100);
    for (let i = 0; i < AUTH_CONFIG.rateLimitMaxAttempts; i++) {
      layeredLimiter.recordFailure(`pair:${attackerIp}:${testEmail}`);
      layeredLimiter.recordFailure(`ip:${attackerIp}`);
      layeredLimiter.recordFailure(`id:${testEmail}`);
    }
    assert(
      !layeredLimiter.check(`pair:${attackerIp}:${testEmail}`, AUTH_CONFIG.rateLimitMaxAttempts).allowed,
      "Attacker IP is throttled for target email after 5 failed attempts"
    );
    assert(
      layeredLimiter.check(`pair:${staffIp}:${testEmail}`, AUTH_CONFIG.rateLimitMaxAttempts).allowed &&
        layeredLimiter.check(`id:${testEmail}`, AUTH_CONFIG.rateLimitAccountMaxAttempts).allowed,
      "Legitimate staff from another IP is NOT locked out after 5 attacker attempts (anti-DoS)"
    );

    // Persisted DB-backed sliding-window test (bounded by time window and DB_RATE_LIMIT_MAX_SCAN)
    assert(
      DB_RATE_LIMIT_MAX_SCAN > 0 && DB_RATE_LIMIT_MAX_SCAN <= 500,
      `DB rate-limit query scan limit is strictly bounded (${DB_RATE_LIMIT_MAX_SCAN})`
    );
    for (let i = 0; i < AUTH_CONFIG.rateLimitMaxAttempts; i++) {
      const row = await prisma.auditLog.create({
        data: {
          action: AUDIT_ACTIONS.AUTH_LOGIN_FAILED,
          ipAddress: attackerIp,
          userAgent: "phase2-test",
          details: { attemptIdentifier: testEmail, reason: "test" },
        },
      });
      createdAuditIds.push(row.id);
    }

    const persistedBlocked = await checkPersistedLoginRateLimit(attackerIp, testEmail);
    assert(
      !persistedBlocked.allowed && persistedBlocked.retryAfterSeconds > 0,
      "Persisted DB rate limit blocks attacker (ip, email) even with empty in-memory Map"
    );

    const persistedOtherIp = await checkPersistedLoginRateLimit(staffIp, testEmail);
    assert(
      persistedOtherIp.allowed,
      "Persisted DB rate limit does NOT block legitimate staff IP after 5 attacker failures"
    );

    // Issue 5.1A: Attacker logs into ANOTHER account from same IP -> MUST NOT reset victim's pair counter!
    const attackerOwnEmail = `attacker.own.${Date.now()}@sanfelipe.gov.ph`;
    const attackerOwnSuccess = await prisma.auditLog.create({
      data: {
        action: AUDIT_ACTIONS.AUTH_LOGIN_SUCCESS,
        ipAddress: attackerIp,
        userAgent: "phase2-test",
        details: { attemptIdentifier: attackerOwnEmail, role: "staff" },
      },
    });
    createdAuditIds.push(attackerOwnSuccess.id);

    const stillBlockedAfterOtherAcctLogin = await checkPersistedLoginRateLimit(
      attackerIp,
      testEmail
    );
    assert(
      !stillBlockedAfterOtherAcctLogin.allowed,
      "Successful login to another account from same IP does NOT reset victim pair counter (Issue 5.1)"
    );

    // Issue 5.1B: Legitimate staff logs in from IP B -> MUST NOT reset attacker IP A's pair counter!
    const staffIpSuccess = await prisma.auditLog.create({
      data: {
        action: AUDIT_ACTIONS.AUTH_LOGIN_SUCCESS,
        ipAddress: staffIp,
        userAgent: "phase2-test",
        details: { attemptIdentifier: testEmail, role: "super-admin" },
      },
    });
    createdAuditIds.push(staffIpSuccess.id);

    const stillBlockedAfterStaffIpLogin = await checkPersistedLoginRateLimit(
      attackerIp,
      testEmail
    );
    assert(
      !stillBlockedAfterStaffIpLogin.allowed,
      "Legitimate login from IP B does NOT reset attacker IP A pair failure counter (Issue 5.1)"
    );

    // Issue 5.2: >200 unrelated login failure events MUST NOT evict target's persisted failure history!
    const noisePrefix = `noise.${Date.now()}`;
    const noiseRows = Array.from({ length: 210 }, (_, idx) => ({
      action: AUDIT_ACTIONS.AUTH_LOGIN_FAILED,
      ipAddress: `192.0.2.${(idx % 200) + 1}`,
      userAgent: "phase2-noise-test",
      details: { attemptIdentifier: `${noisePrefix}.${idx}@example.com`, reason: "noise" },
    }));
    await prisma.auditLog.createMany({ data: noiseRows });

    const stillBlockedAfterNoise = await checkPersistedLoginRateLimit(
      attackerIp,
      testEmail
    );
    assert(
      !stillBlockedAfterNoise.allowed,
      "210 unrelated login failure events do NOT evict target pair failure history (Issue 5.2)"
    );

    // Clean up noise rows immediately
    await prisma.auditLog.deleteMany({
      where: { userAgent: "phase2-noise-test" },
    });

    // Verify successful login from SAME IP + SAME EMAIL resets persisted pair window
    const successRow = await prisma.auditLog.create({
      data: {
        action: AUDIT_ACTIONS.AUTH_LOGIN_SUCCESS,
        ipAddress: attackerIp,
        userAgent: "phase2-test",
        details: { attemptIdentifier: testEmail, role: "super-admin" },
      },
    });
    createdAuditIds.push(successRow.id);

    const persistedAfterSuccess = await checkPersistedLoginRateLimit(attackerIp, testEmail);
    assert(
      persistedAfterSuccess.allowed,
      "Persisted DB rate limit resets pair counter ONLY when both IP and email match AUTH_LOGIN_SUCCESS"
    );

    // =========================================================================
    // SECTION 5: FIND-08 — Safe Server Action Error Handling
    // =========================================================================
    console.log("\n--- SECTION 5: FIND-08 (Server Action Safe Error Handling) ---");

    // Calling Server Actions outside a Next.js request context causes requireUser() / cookies()
    // to throw an unexpected runtime error — verify none of the 7 actions leak raw error text!
    const origConsoleError = console.error;
    console.error = () => {}; // suppress expected error log noise during negative test
    try {
      const actionChecks: Array<{ name: string; run: () => Promise<{ success: boolean; error?: string; statusCode?: number }> }> = [
        { name: "updateOfficeAction", run: () => updateOfficeAction("fake-id", { name: "Test" } as never) },
        { name: "updateRoleAction", run: () => updateRoleAction("fake-id", { name: "Test" } as never) },
        { name: "updateRolePermissionsAction", run: () => updateRolePermissionsAction("fake-id", []) },
        { name: "updateUserAction", run: () => updateUserAction("fake-id", { name: "Test" } as never) },
        { name: "setUserStatusAction", run: () => setUserStatusAction("fake-id", "ACTIVE") },
        { name: "resetUserPasswordAction", run: () => resetUserPasswordAction("fake-id", "StrongPass123!") },
        { name: "deleteUserAction", run: () => deleteUserAction("fake-id") },
      ];

      for (const check of actionChecks) {
        console.error = () => {};
        let res: { success: boolean; error?: string; statusCode?: number };
        try {
          res = await check.run();
        } finally {
          console.error = origConsoleError;
        }
        const isSafeAuthRejection =
          res.success === false &&
          res.statusCode === 401 &&
          res.error === "Authentication required to access this resource.";
        assert(
          isSafeAuthRejection,
          `${check.name} catches AuthError cleanly and returns 401 without falling through to 500`,
          `received: ${JSON.stringify(res)}`
        );
      }
    } finally {
      console.error = origConsoleError;
    }

    // Also verify zero raw `error instanceof Error ? error.message` patterns remain in those 3 files
    for (const relPath of [
      "src/app/(cms)/admin/offices/actions.ts",
      "src/app/(cms)/admin/roles/actions.ts",
      "src/app/(cms)/admin/users/actions.ts",
    ]) {
      const content = fs.readFileSync(path.resolve(process.cwd(), relPath), "utf-8");
      assert(
        !content.includes("error instanceof Error ? error.message"),
        `${relPath} contains no raw error.message catch fallback`
      );
      assert(
        content.includes("AuthError"),
        `${relPath} explicitly handles AuthError`
      );
    }

    // =========================================================================
    // SECTION 6: FIND-04 — Protected Major Dependency Pins
    // =========================================================================
    console.log("\n--- SECTION 6: FIND-04 (Dependency Pin & Scope Integrity) ---");

    const pkgJson = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf-8")
    );
    assert(pkgJson.dependencies.next === "16.4.6", "Next.js remains pinned at 16.4.6");
    assert(pkgJson.dependencies.react === "19.3.0", "React remains pinned at 19.3.0");
    assert(pkgJson.dependencies["react-dom"] === "19.3.0", "React DOM remains pinned at 19.3.0");
    assert(
      typeof pkgJson.dependencies.zod === "string" && pkgJson.dependencies.zod.includes("3."),
      `Zod remains on v3 line (${pkgJson.dependencies.zod})`
    );
    assert(
      pkgJson.dependencies["@prisma/client"] === "6.19.3" &&
        pkgJson.devDependencies.prisma === "6.19.3",
      "Prisma remains pinned at 6.19.3"
    );
  } finally {
    if (createdAuditIds.length > 0) {
      await prisma.auditLog.deleteMany({
        where: { id: { in: createdAuditIds } },
      });
    }
    await prisma.auditLog.deleteMany({
      where: { userAgent: "phase2-noise-test" },
    });
    await prisma.$disconnect();
  }

  console.log("\n=====================================================================");
  console.log(`PHASE 2 SECURITY REMEDIATION SUMMARY: ${passed} passed, ${failed} failed`);
  console.log("=====================================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error("Unhandled test runner error:", err);
  process.exit(1);
});
