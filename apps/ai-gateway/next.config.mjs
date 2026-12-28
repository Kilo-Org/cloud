import { withSentryConfig } from '@sentry/nextjs/config';
import { resolve } from 'path';

const monorepoRoot = resolve(import.meta.dirname, '../..');

if (process.env.VERCEL_TARGET_ENV === 'staging') {
  throw new Error('The staging Vercel target is retired and cannot be built.');
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,

  // Typechecking is enforced locally and in GitHub Actions CI. Hosted Vercel
  // builds only run after that gate and would otherwise repeat the same
  // single-threaded tsc pass in the deployment build.
  typescript: {
    ignoreBuildErrors: process.env.VERCEL === '1' || process.env.CI_SKIP_NEXT_TYPECHECK === '1',
  },

  // Strip console.debug from production builds; keep error, warn, info, and log. Production info
  // lines carry documented operational signals (Bouncer STS token counts, usage publication
  // failures, legacy org-header use), so per-request traces use debug.
  compiler: {
    removeConsole:
      process.env.NODE_ENV === 'production' ? { exclude: ['error', 'warn', 'info', 'log'] } : false,
  },

  // Inlined at build time, so no request or runtime variable can change them:
  // - the gateway authenticates by bearer token only and never reads the NextAuth
  //   session cookie (packages/web-shared/src/lib/user/server.ts);
  // - it names the STS `ai-gateway` workload of its Vercel identity. STS grants the secure-proxy
  //   forward scope and the web internal sender scopes to that workload only, and that grant is
  //   the real check; the inline only spares other builds a mint STS would refuse
  //   (packages/web-shared/src/lib/ai-gateway/providers/secure-proxy-sender.ts,
  //   packages/web-shared/src/lib/web-internal-sts.ts).
  env: {
    KILO_BROWSER_SESSIONS: 'disabled',
    KILO_STS_WORKLOAD: 'ai-gateway',
  },

  // Both values MUST be set to the monorepo root and kept in sync; see
  // apps/web/next.config.mjs. The routes are served from packages/web-shared.
  outputFileTracingRoot: monorepoRoot,
  turbopack: {
    root: monorepoRoot,
  },

  // packages/web-shared/src/lib/email.ts reads these at runtime.
  outputFileTracingIncludes: {
    '/**': ['../../packages/web-shared/src/emails/*.html'],
  },

  // Same as apps/web, so gateway clients see identical trailing-slash handling.
  skipTrailingSlashRedirect: true,

  // The apps/web security headers that matter for API-only JSON and SSE
  // responses. The others (X-Frame-Options, COOP, COEP, CORP,
  // Permissions-Policy, X-XSS-Protection) govern how browsers render, frame,
  // or embed documents and subresources, which this app does not serve.
  async headers() {
    // Public gateway endpoints authenticate solely by Bearer token and never read cookies,
    // so wildcard CORS safely enables browser SPAs. Internal routes stay excluded.
    const corsHeaders = [
      { key: 'Access-Control-Allow-Origin', value: '*' },
      { key: 'Access-Control-Allow-Methods', value: 'GET, POST, OPTIONS' },
      {
        key: 'Access-Control-Allow-Headers',
        value: 'Authorization, Content-Type, Accept, X-KiloCode-OrganizationId, *',
      },
      {
        key: 'Access-Control-Expose-Headers',
        value:
          'Retry-After, retry-after-ms, WWW-Authenticate, x-should-retry, x-request-id, request-id, x-kilo-resolved-model',
      },
      { key: 'Access-Control-Max-Age', value: '86400' },
    ];
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
        ],
      },
      {
        source: '/.well-known/oauth-protected-resource',
        headers: corsHeaders,
      },
      {
        source: '/.well-known/oauth-protected-resource/:path((?!api/v1/internal(?:/|$)).*)',
        headers: corsHeaders,
      },
      {
        source: '/api/v1/:path((?!internal(?:/|$)).*)',
        headers: corsHeaders,
      },
      {
        source: '/api/v1beta/:path*',
        headers: corsHeaders,
      },
    ];
  },
};

/** @type {import('@sentry/nextjs/config').SentryBuildOptions} */
const sentryConfig = {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: process.env.SENTRY_AUTH_TOKEN,
  silent: !process.env.CI,
  bundleSizeOptimizations: {
    excludeDebugStatements: true,
  },
  telemetry: false,
};

const skipSentry = process.env.CI_SKIP_SENTRY === '1' && !process.env.SENTRY_AUTH_TOKEN;

export default process.env.NODE_ENV === 'development' || skipSentry
  ? nextConfig
  : withSentryConfig(nextConfig, sentryConfig);
