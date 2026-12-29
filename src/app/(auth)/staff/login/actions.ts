"use server";

import { redirect } from "next/navigation";
import { prisma } from "@/server/db/client";
import { loginSchema, type LoginInput } from "@/lib/validation/auth";
import { verifyPassword } from "@/server/auth/password";
import { createSession, revokeCurrentSession } from "@/server/auth/session";
import { AUTH_CONFIG } from "@/server/auth/config";
import {
  authRateLimiter,
  checkPersistedLoginRateLimit,
} from "@/server/auth/rate-limit";
import {
  validateRequestOrigin,
  getClientContext,
} from "@/server/auth/request-context";
import { recordAuditEvent } from "@/server/audit/service";
import { AUDIT_ACTIONS } from "@/server/audit/constants";

export interface LoginActionResult {
  success: boolean;
  message?: string;
  fieldErrors?: Partial<Record<keyof LoginInput, string[]>>;
  redirectTo?: string;
}

/**
 * Pre-computed valid Argon2id hash used to mitigate timing side-channels
 * when a non-existent email identifier is submitted.
 */
const TIMING_MITIGATION_HASH =
  "$argon2id$v=19$m=19456,t=2,p=1$c2FudGhlbGlwZWF1dGg$Z/E3Q8i9E+yYQh40h0rR6qg6wZ0l1k9uF7k0v6n2p8A";

/**
 * Server action processing municipal staff login submissions.
 * Validates credentials using Argon2id, checks rate limits, creates PostgreSQL
 * session records, and sets an HttpOnly cookie upon success.
 */
export async function authenticateStaff(
  data: unknown
): Promise<LoginActionResult> {
  // 1. Origin / CSRF Verification
  const isOriginValid = await validateRequestOrigin();
  if (!isOriginValid) {
    return {
      success: false,
      message: "Request origin validation failed. Please refresh the page and try again.",
    };
  }

  const { ipAddress, userAgent } = await getClientContext();

  // 2. Schema Validation
  const result = loginSchema.safeParse(data);
  if (!result.success) {
    const flattened = result.error.flatten().fieldErrors;
    return {
      success: false,
      message: "Please correct the errors in the form.",
      fieldErrors: flattened,
    };
  }

  const normalizedEmail = result.data.email.trim().toLowerCase();
  const rawPassword = result.data.password;

  const pairKey = `pair:${ipAddress}:${normalizedEmail}`;
  const ipKey = `ip:${ipAddress}`;
  const idKey = `id:${normalizedEmail}`;

  // 3. Layered Rate Limit Check (in-memory + bounded DB-backed sliding window)
  const pairLimit = authRateLimiter.check(pairKey, AUTH_CONFIG.rateLimitMaxAttempts);
  const ipLimit = authRateLimiter.check(ipKey, AUTH_CONFIG.rateLimitIpMaxAttempts);
  const idLimit = authRateLimiter.check(idKey, AUTH_CONFIG.rateLimitAccountMaxAttempts);
  const persistedLimit = await checkPersistedLoginRateLimit(ipAddress, normalizedEmail);

  if (
    !pairLimit.allowed ||
    !ipLimit.allowed ||
    !idLimit.allowed ||
    !persistedLimit.allowed
  ) {
    const retryAfter = Math.max(
      pairLimit.retryAfterSeconds,
      ipLimit.retryAfterSeconds,
      idLimit.retryAfterSeconds,
      persistedLimit.retryAfterSeconds
    );
    await recordAuditEvent({
      action: AUDIT_ACTIONS.AUTH_RATE_LIMITED,
      details: {
        attemptIdentifier: normalizedEmail,
        retryAfterSeconds: retryAfter,
      },
      ipAddress,
      userAgent,
    });

    return {
      success: false,
      message: `Too many failed login attempts. Please wait ${Math.ceil(retryAfter / 60)} minutes before trying again.`,
    };
  }

  // 4. Lookup User in PostgreSQL
  const user = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    include: {
      role: true,
      office: true,
    },
  });

  // 5. Account Check & Timing-Mitigated Verification
  if (!user) {
    // Consume equivalent Argon2id compute time to prevent user enumeration
    await verifyPassword(rawPassword, TIMING_MITIGATION_HASH);

    authRateLimiter.recordFailure(pairKey);
    authRateLimiter.recordFailure(ipKey);
    authRateLimiter.recordFailure(idKey);

    await recordAuditEvent({
      action: AUDIT_ACTIONS.AUTH_LOGIN_FAILED,
      details: {
        attemptIdentifier: normalizedEmail,
        reason: "Generic credential mismatch",
      },
      ipAddress,
      userAgent,
    });

    return {
      success: false,
      message: "Invalid email or password.",
    };
  }

  // 6. Verify Argon2id Password Hash
  const isPasswordValid = await verifyPassword(rawPassword, user.passwordHash);

  if (!isPasswordValid) {
    authRateLimiter.recordFailure(pairKey);
    authRateLimiter.recordFailure(ipKey);
    authRateLimiter.recordFailure(idKey);

    await recordAuditEvent({
      action: AUDIT_ACTIONS.AUTH_LOGIN_FAILED,
      userId: user.id,
      officeId: user.officeId,
      details: {
        attemptIdentifier: normalizedEmail,
        reason: "Invalid password",
      },
      ipAddress,
      userAgent,
    });

    return {
      success: false,
      message: "Invalid email or password.",
    };
  }

  // 7. Verify Account Status
  if (user.status !== "ACTIVE") {
    authRateLimiter.recordFailure(pairKey);
    authRateLimiter.recordFailure(ipKey);
    authRateLimiter.recordFailure(idKey);

    await recordAuditEvent({
      action: AUDIT_ACTIONS.AUTH_LOGIN_FAILED,
      userId: user.id,
      officeId: user.officeId,
      details: {
        attemptIdentifier: normalizedEmail,
        reason: `Account status is ${user.status}`,
      },
      ipAddress,
      userAgent,
    });

    return {
      success: false,
      message: "Invalid email or password.",
    };
  }

  // 7.1 Verify Operational Status of Assigned Municipal Office
  if (!user.role.isSystemScope && user.office?.status === "INACTIVE") {
    authRateLimiter.recordFailure(pairKey);
    authRateLimiter.recordFailure(ipKey);
    authRateLimiter.recordFailure(idKey);

    await recordAuditEvent({
      action: AUDIT_ACTIONS.AUTH_LOGIN_FAILED,
      userId: user.id,
      officeId: user.officeId,
      details: {
        attemptIdentifier: normalizedEmail,
        reason: "Assigned municipal office is currently inactive",
      },
      ipAddress,
      userAgent,
    });

    return {
      success: false,
      message: "Invalid email or password.",
    };
  }

  // 8. Successful Authentication: Reset pair and account counters only
  // (never reset IP-wide counter so logging into one account cannot bypass IP throttling)
  authRateLimiter.reset(pairKey);
  authRateLimiter.reset(idKey);

  // 9. Create Server Session & Set HttpOnly Cookie
  await createSession(user.id, {
    ipAddress,
    userAgent,
  });

  // 10. Update lastLoginAt
  await prisma.user.update({
    where: { id: user.id },
    data: { lastLoginAt: new Date() },
  });

  // 11. Record Audit Log Entry
  await recordAuditEvent({
    action: AUDIT_ACTIONS.AUTH_LOGIN_SUCCESS,
    userId: user.id,
    officeId: user.officeId,
    details: {
      role: user.role.slug,
      attemptIdentifier: normalizedEmail,
    },
    ipAddress,
    userAgent,
  });

  return {
    success: true,
    redirectTo: "/admin",
  };
}

/**
 * Server action processing municipal staff logout.
 * Revokes the server-side session in PostgreSQL, deletes the cookie,
 * logs the security event, and redirects to the login screen.
 */
export async function logoutStaff(): Promise<void> {
  const { ipAddress, userAgent } = await getClientContext();
  const userId = await revokeCurrentSession();

  if (userId) {
    await recordAuditEvent({
      action: AUDIT_ACTIONS.AUTH_LOGOUT,
      userId,
      ipAddress,
      userAgent,
    });
  }

  redirect("/staff/login");
}
