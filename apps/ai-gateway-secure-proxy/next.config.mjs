import { resolve } from 'path';

const monorepoRoot = resolve(import.meta.dirname, '../..');

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,

  // Typechecking is enforced locally and in GitHub Actions CI. Hosted Vercel
  // builds only run after that gate and would otherwise repeat the same
  // single-threaded tsc pass in the deployment build.
  typescript: {
    ignoreBuildErrors: process.env.VERCEL === '1' || process.env.CI_SKIP_NEXT_TYPECHECK === '1',
  },

  // Both values MUST be set to the monorepo root and kept in sync; see apps/web/next.config.mjs.
  outputFileTracingRoot: monorepoRoot,
  turbopack: {
    root: monorepoRoot,
  },

  async headers() {
    // The proxy serves JSON only, so no page needs framing or a document policy.
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Frame-Options', value: 'DENY' },
          {
            key: 'Content-Security-Policy',
            value: "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
