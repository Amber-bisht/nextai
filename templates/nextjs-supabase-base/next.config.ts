import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  turbopack: {
    root: process.cwd(),
  },
  // The harness gate runs `tsc --noEmit` itself and then sets this flag so the
  // build does not type-check a second time. A plain `npm run build` (e.g. on
  // Vercel) still type-checks.
  typescript: {
    ignoreBuildErrors: process.env.NEXT_AMBER_SKIP_BUILD_TYPECHECK === "1",
  },
  images: {
    // Only Supabase Storage is allowed for next/image. Use a plain <img>
    // (or `unoptimized`) for any other remote image.
    remotePatterns: [
      { protocol: "https", hostname: "*.supabase.co", pathname: "/storage/v1/**" },
      { protocol: "https", hostname: "*.supabase.in", pathname: "/storage/v1/**" },
    ],
  },
};

export default nextConfig;
