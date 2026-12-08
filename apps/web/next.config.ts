import type { NextConfig } from "next";

// Optional same-origin proxy (Contract 9). When API_PROXY_TARGET is set at build time,
// /api/:path* is rewritten to the API and the client uses relative URLs, so the session
// cookie is first-party (no SameSite=None) and CORS is not involved.
const apiProxyTarget = process.env.API_PROXY_TARGET?.trim().replace(/\/+$/, "") || "";

// frame-ancestors only limits who may embed the Studio; it does not affect the preview
// iframe the Studio embeds (a different origin), so no frame-src restriction is added here.
const securityHeaders = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'self'" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  env: {
    NEXT_PUBLIC_API_SAME_ORIGIN: apiProxyTarget ? "1" : "",
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  async rewrites() {
    if (!apiProxyTarget) return [];
    return [{ source: "/api/:path*", destination: `${apiProxyTarget}/api/:path*` }];
  },
};

export default nextConfig;
