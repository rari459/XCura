import type { NextConfig } from "next";

// Configured for Next.js 16 App Router SSR + /api/* routes on Firebase App Hosting.
// Keep `pg` and `@electric-sql/pglite` external so server routes connect to Supabase
// Cloud Postgres over TLS at runtime without Turbopack bundling warnings.
const nextConfig: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  serverExternalPackages: ["@electric-sql/pglite", "pg"],
  images: {
    unoptimized: true,
  },
};

export default nextConfig;
