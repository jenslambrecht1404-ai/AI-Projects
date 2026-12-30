import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // NOTE: Next.js has no `bodySizeLimit`-style config for App Router Route
  // Handlers (only for Server Actions, which this app doesn't use for the
  // upload). The transcript's actual size limit is enforced explicitly in
  // src/app/api/generate/route.ts (MAX_TRANSCRIPT_BYTES) and in the
  // upload form's client-side validation — not here.

  // Allow canvas module for server-side diagram rendering
  serverExternalPackages: ["canvas"],
  // Silence Turbopack warning — no webpack-specific config needed
  turbopack: {},
};

export default nextConfig;
