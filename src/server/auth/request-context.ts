import { isIP } from "node:net";
import { headers } from "next/headers";

/**
 * Validates and normalizes an IPv4 or IPv6 literal using Node's `net.isIP()`.
 * Normalizes IPv4-mapped IPv6 addresses (e.g. `::ffff:203.0.113.1`) to their
 * canonical IPv4 form (`203.0.113.1`), and rejects malformed strings (e.g. `:::::`).
 */
export function normalizeIpLiteral(candidate: string): string | null {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > 45) return null;

  const version = isIP(trimmed);
  if (version === 0) return null;

  if (version === 6 && trimmed.toLowerCase().startsWith("::ffff:")) {
    const mappedV4 = trimmed.slice(7);
    if (isIP(mappedV4) === 4) {
      return mappedV4;
    }
  }

  return trimmed.toLowerCase();
}

export function isValidIpLiteral(candidate: string): boolean {
  return normalizeIpLiteral(candidate) !== null;
}

/**
 * Extracts the client IP address from request headers without trusting client-prepended
 * leftmost X-Forwarded-For values.
 *
 * Behind a single trusted edge reverse proxy, the proxy appends the remote address to the
 * right of X-Forwarded-For. Taking the rightmost valid IP prevents trivial spoofing via a
 * client-supplied `X-Forwarded-For: 1.2.3.4` header. Falls back to validated `x-real-ip`
 * only when `x-forwarded-for` is absent, and finally to `127.0.0.1` for local dev/tests.
 *
 * NOTE: Production proxy hop count on Railway must be operationally verified against live
 * edge headers to confirm no additional internal proxy IP is appended after the client IP.
 */
export function extractClientIpFromHeaders(
  getHeader: (name: string) => string | null
): string {
  const forwardedFor = getHeader("x-forwarded-for");
  if (forwardedFor) {
    const parts = forwardedFor
      .split(",")
      .map((part) => normalizeIpLiteral(part))
      .filter((part): part is string => part !== null);
    if (parts.length > 0) {
      return parts[parts.length - 1];
    }
  }

  const realIp = getHeader("x-real-ip");
  if (realIp) {
    const normalizedRealIp = normalizeIpLiteral(realIp);
    if (normalizedRealIp) {
      return normalizedRealIp;
    }
  }

  return "127.0.0.1";
}

/**
 * Validates request Origin against Host for state-changing auth Server Actions.
 *
 * - Whenever `origin` is present, it MUST parse as a valid URL whose `host` matches `host`.
 * - In production (`isProd === true`), missing `origin` or `host` FAILS CLOSED (`false`),
 *   and `origin` MUST use `https:` protocol.
 * - Outside production (`isProd === false`), missing `origin` is permitted so direct
 *   server-side tests and local scripts continue functioning, and `http:` / `https:` are allowed.
 */
export function isAllowedRequestOrigin(
  origin: string | null,
  host: string | null,
  isProd: boolean
): boolean {
  const normalizedHost = host?.trim().toLowerCase() || "";
  const normalizedOrigin = origin?.trim() || "";

  if (!normalizedOrigin) {
    return !isProd;
  }

  if (!normalizedHost) {
    return false;
  }

  try {
    const originUrl = new URL(normalizedOrigin);
    if (isProd) {
      if (originUrl.protocol !== "https:") {
        return false;
      }
    } else if (originUrl.protocol !== "https:" && originUrl.protocol !== "http:") {
      return false;
    }
    return originUrl.host.toLowerCase() === normalizedHost;
  } catch {
    return false;
  }
}

/**
 * Next.js Server Action helper: validates Origin against Host using request headers.
 */
export async function validateRequestOrigin(): Promise<boolean> {
  const headerList = await headers();
  return isAllowedRequestOrigin(
    headerList.get("origin"),
    headerList.get("host"),
    process.env.NODE_ENV === "production"
  );
}

/**
 * Next.js Server Action helper: extracts sanitized client network context.
 */
export async function getClientContext(): Promise<{
  ipAddress: string;
  userAgent: string;
}> {
  const headerList = await headers();
  const ipAddress = extractClientIpFromHeaders((name) => headerList.get(name));
  const rawUserAgent = headerList.get("user-agent") || "unknown";
  const userAgent = rawUserAgent.slice(0, 512);
  return { ipAddress, userAgent };
}
