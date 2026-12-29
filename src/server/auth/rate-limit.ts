import "server-only";
import { AUTH_CONFIG } from "@/server/auth/config";
import { prisma } from "@/server/db/client";
import { AUDIT_ACTIONS } from "@/server/audit/constants";

interface AttemptRecord {
  timestamps: number[];
}

export const RATE_LIMIT_MAX_STORE_ENTRIES = 10_000;
export const DB_RATE_LIMIT_MAX_SCAN = 200;

/**
 * Bounded in-memory sliding window rate limiter for authentication endpoints.
 * Tracks failed authentication attempts by key (composite ip+email, IP, or email).
 *
 * Paired with `checkPersistedLoginRateLimit()` (backed by bounded queries on `audit_logs`)
 * so throttling survives container restarts and multi-replica deployments without requiring
 * an external cache service or schema migration.
 */
export class RateLimiter {
  private store = new Map<string, AttemptRecord>();
  private lastCleanup = Date.now();
  private readonly maxEntries: number;
  private readonly windowMs: number;

  constructor(
    maxEntries: number = RATE_LIMIT_MAX_STORE_ENTRIES,
    windowMs: number = AUTH_CONFIG.rateLimitWindowMs
  ) {
    this.maxEntries = Math.max(1, maxEntries);
    this.windowMs = Math.max(1, windowMs);
  }

  public get size(): number {
    return this.store.size;
  }

  /**
   * Cleans up expired entries periodically to prevent memory leaks.
   */
  private cleanup(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastCleanup < 60_000) return;

    this.lastCleanup = now;
    const cutoff = now - this.windowMs;

    for (const [key, record] of this.store.entries()) {
      const active = record.timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.store.delete(key);
      } else {
        record.timestamps = active;
      }
    }
  }

  /**
   * Checks if a key is currently rate-limited against `maxAttempts`.
   */
  public check(
    key: string,
    maxAttempts: number = AUTH_CONFIG.rateLimitMaxAttempts
  ): { allowed: boolean; retryAfterSeconds: number } {
    this.cleanup();
    const record = this.store.get(key);
    if (!record) {
      return { allowed: true, retryAfterSeconds: 0 };
    }

    const now = Date.now();
    const cutoff = now - this.windowMs;
    const activeAttempts = record.timestamps.filter((ts) => ts > cutoff);

    if (activeAttempts.length >= maxAttempts) {
      const oldestActive = activeAttempts[0];
      const remainingMs = oldestActive + this.windowMs - now;
      const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
      return { allowed: false, retryAfterSeconds };
    }

    return { allowed: true, retryAfterSeconds: 0 };
  }

  /**
   * Records a failed authentication attempt while enforcing the hard Map size cap.
   */
  public recordFailure(key: string): void {
    const now = Date.now();
    const cutoff = now - this.windowMs;

    if (!this.store.has(key) && this.store.size >= this.maxEntries) {
      this.cleanup(true);
      while (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey === undefined) break;
        this.store.delete(oldestKey);
      }
    }

    const record = this.store.get(key) ?? { timestamps: [] };
    const active = record.timestamps.filter((ts) => ts > cutoff);
    active.push(now);

    // Refresh insertion order so recently active keys are not prematurely evicted
    this.store.delete(key);
    this.store.set(key, { timestamps: active });
  }

  /**
   * Clears failed attempts upon successful authentication.
   */
  public reset(key: string): void {
    this.store.delete(key);
  }
}

/**
 * Bounded PostgreSQL sliding-window login rate-limit check using existing `audit_logs`.
 * Strictly bounded by both time window (`AUTH_CONFIG.rateLimitWindowMs`) and row limit
 * (`DB_RATE_LIMIT_MAX_SCAN`), requiring no new tables, migrations, or external services.
 */
export async function checkPersistedLoginRateLimit(
  ipAddress: string,
  normalizedEmail: string
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const now = Date.now();
  const windowStart = new Date(now - AUTH_CONFIG.rateLimitWindowMs);

  try {
    const recentEvents = await prisma.auditLog.findMany({
      where: {
        action: {
          in: [AUDIT_ACTIONS.AUTH_LOGIN_FAILED, AUDIT_ACTIONS.AUTH_LOGIN_SUCCESS],
        },
        createdAt: { gte: windowStart },
        OR: [
          { ipAddress },
          {
            details: {
              path: ["attemptIdentifier"],
              equals: normalizedEmail,
            },
          },
        ],
      },
      orderBy: { createdAt: "desc" },
      take: DB_RATE_LIMIT_MAX_SCAN,
      select: {
        action: true,
        ipAddress: true,
        details: true,
        createdAt: true,
      },
    });

    const pairFailures: number[] = [];
    const ipFailures: number[] = [];
    const emailFailures: number[] = [];

    let pairReset = false;
    let emailReset = false;

    for (const event of recentEvents) {
      const eventIp = event.ipAddress ?? "";
      const details =
        event.details && typeof event.details === "object"
          ? (event.details as Record<string, unknown>)
          : null;
      const attemptEmail =
        typeof details?.attemptIdentifier === "string"
          ? details.attemptIdentifier.trim().toLowerCase()
          : "";
      const ts = event.createdAt.getTime();

      if (event.action === AUDIT_ACTIONS.AUTH_LOGIN_SUCCESS) {
        // Reset the (ip, email) pair counter ONLY when both IP and email match.
        // Never reset ipFailures on login success so logging into one account
        // cannot erase IP-wide password-spraying counters.
        if (eventIp === ipAddress && attemptEmail === normalizedEmail) {
          pairReset = true;
        }
        if (attemptEmail && attemptEmail === normalizedEmail) {
          emailReset = true;
        }
        continue;
      }

      if (eventIp === ipAddress) {
        ipFailures.push(ts);
      }
      if (!emailReset && attemptEmail === normalizedEmail) {
        emailFailures.push(ts);
      }
      if (!pairReset && eventIp === ipAddress && attemptEmail === normalizedEmail) {
        pairFailures.push(ts);
      }
    }

    const checks: Array<{ timestamps: number[]; limit: number }> = [
      { timestamps: pairFailures, limit: AUTH_CONFIG.rateLimitMaxAttempts },
      { timestamps: ipFailures, limit: AUTH_CONFIG.rateLimitIpMaxAttempts },
      { timestamps: emailFailures, limit: AUTH_CONFIG.rateLimitAccountMaxAttempts },
    ];

    let maxRetryAfter = 0;
    for (const { timestamps, limit } of checks) {
      if (timestamps.length >= limit) {
        // timestamps are descending; oldest within the limit window is at index (limit - 1)
        const oldestRelevant = timestamps[limit - 1];
        const remainingMs = oldestRelevant + AUTH_CONFIG.rateLimitWindowMs - now;
        const retryAfter = Math.max(1, Math.ceil(remainingMs / 1000));
        if (retryAfter > maxRetryAfter) {
          maxRetryAfter = retryAfter;
        }
      }
    }

    if (maxRetryAfter > 0) {
      return { allowed: false, retryAfterSeconds: maxRetryAfter };
    }

    return { allowed: true, retryAfterSeconds: 0 };
  } catch (error) {
    console.error("[AUTH RATE LIMIT] Persisted rate-limit query failed:", error);
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

// Global instance in server memory
export const authRateLimiter = new RateLimiter();
