import type { NextConfig } from "next";

function getValidatedCloudinaryCloudName(rawValue?: string): string | null {
  const trimmed = rawValue?.trim() ?? "";
  return /^[a-zA-Z0-9_-]+$/.test(trimmed) ? trimmed : null;
}

const isProdAtConfigLoad = process.env.NODE_ENV === "production";
const initialCloudName = getValidatedCloudinaryCloudName(
  process.env.CLOUDINARY_CLOUD_NAME
);

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  reactCompiler: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  images: {
    remotePatterns: initialCloudName
      ? [
          {
            protocol: "https",
            hostname: "res.cloudinary.com",
            pathname: `/${initialCloudName}/**`,
          },
        ]
      : isProdAtConfigLoad
        ? []
        : [
            {
              protocol: "https",
              hostname: "res.cloudinary.com",
              pathname: "/**",
            },
          ],
  },
  experimental: {
    serverActions: {
      bodySizeLimit: "20mb",
    },
  },
  async headers() {
    const isProd = process.env.NODE_ENV === "production";
    const activeCloudName = getValidatedCloudinaryCloudName(
      process.env.CLOUDINARY_CLOUD_NAME
    );
    const scriptSrc = isProd
      ? "script-src 'self' 'unsafe-inline'"
      : "script-src 'self' 'unsafe-inline' 'unsafe-eval'";
    const cloudinaryImgOrigin = activeCloudName
      ? ` https://res.cloudinary.com/${activeCloudName}/`
      : isProd
        ? ""
        : " https://res.cloudinary.com";
    const cspDirectives = [
      "default-src 'self'",
      scriptSrc,
      "style-src 'self' 'unsafe-inline'",
      `img-src 'self' blob: data:${cloudinaryImgOrigin} https://*.tile.openstreetmap.org`,
      "font-src 'self' data:",
      "connect-src 'self' https://*.tile.openstreetmap.org",
      "frame-src 'self'",
      "frame-ancestors 'none'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; ");

    const securityHeaders = [
      {
        key: "Content-Security-Policy",
        value: cspDirectives,
      },
      {
        key: "X-Content-Type-Options",
        value: "nosniff",
      },
      {
        key: "X-Frame-Options",
        value: "DENY",
      },
      {
        key: "Referrer-Policy",
        value: "strict-origin-when-cross-origin",
      },
      {
        key: "Permissions-Policy",
        value: "camera=(), microphone=(), geolocation=()",
      },
    ];

    if (isProd) {
      securityHeaders.push({
        key: "Strict-Transport-Security",
        value: "max-age=31536000; includeSubDomains",
      });
    }

    const inlineDocumentViewHeaders = [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "X-Frame-Options", value: "SAMEORIGIN" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      {
        key: "Content-Security-Policy",
        value: "default-src 'none'; frame-ancestors 'self'",
      },
      ...(isProd
        ? [
            {
              key: "Strict-Transport-Security",
              value: "max-age=31536000; includeSubDomains",
            },
          ]
        : []),
    ];

    return [
      {
        source:
          "/((?!documents/[^/]+/view|resolutions/[^/]+/view|api/admin/documents/[^/]+/view|api/admin/resolutions/[^/]+/view).*)",
        headers: securityHeaders,
      },
      {
        source: "/documents/:id/view",
        headers: inlineDocumentViewHeaders,
      },
      {
        source: "/resolutions/:id/view",
        headers: inlineDocumentViewHeaders,
      },
      {
        source: "/api/admin/documents/:id/view",
        headers: inlineDocumentViewHeaders,
      },
      {
        source: "/api/admin/resolutions/:id/view",
        headers: inlineDocumentViewHeaders,
      },
    ];
  },
};

export default nextConfig;
