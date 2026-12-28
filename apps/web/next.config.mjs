import { withSentryConfig } from '@sentry/nextjs/config';
import createMDX from '@next/mdx';
import { readFileSync, statSync } from 'fs';
import { resolve } from 'path';
import NextBundleAnalyzer from '@next/bundle-analyzer';
import { buildAiGatewayRewrites } from './ai-gateway-rewrites.mjs';
import { FOREIGN_RSC_REWRITE } from './foreign-rsc-rewrite.mjs';

const withBundleAnalyzer = NextBundleAnalyzer({
  enabled: process.env.ANALYZE === 'true',
});

const GIT_LFS_POINTER =
  /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:[0-9a-f]{64}\nsize (\d+)\s*$/;

function validateGitLfs() {
  // Resolve relative to this config file so the check works regardless of CWD
  // (e.g. when Storybook loads this config from apps/storybook/)
  const anLfsPath = resolve(import.meta.dirname, 'public/kilo-anim.mp4');
  const stats = statSync(anLfsPath, { throwIfNoEntry: false });

  if (!stats || (stats.size < 1024 && process.env.CI_VERIFY_LFS_POINTER !== '1'))
    throw new Error(`${anLfsPath} was not found in LFS (size: ${stats?.size ?? '-'} bytes).`);

  if (stats.size < 1024) {
    const pointer = readFileSync(anLfsPath, 'utf8').match(GIT_LFS_POINTER);
    if (!pointer || Number(pointer[1]) < 1024)
      throw new Error(`${anLfsPath} is not a valid Git LFS pointer (size: ${stats.size} bytes).`);
  }

  console.log(`✓ LFS file ${anLfsPath} is properly resolved (size: ${stats.size} bytes)`);
}

validateGitLfs();

const monorepoRoot = resolve(import.meta.dirname, '../..');

// Next matches these entries against the request Origin's HOSTNAME only, so an
// entry carrying a port (what `URL.host` yields for `http://127.0.0.1:7900`)
// never matches and every `/_next/*` dev request from that origin is answered
// 403 "Unauthorized" — the app URL a developer or device browser is told to use
// then never hydrates. `hostname` is the form Next compares.
const localNetworkDevOrigins = [
  '10.*.*.*',
  '192.168.*.*',
  ...Array.from({ length: 16 }, (_, index) => `172.${16 + index}.*.*`),
  ...(process.env.APP_URL_OVERRIDE ? [new URL(process.env.APP_URL_OVERRIDE).hostname] : []),
];

// Next tests these expressions against the raw request URL, before path decoding.
const privateDevRequestPaths = [
  '/kfactory-workflow-approval',
  '/api/auth/kfactory/workflow-approval',
  '/api/internal/kfactory/workflow-approval',
  '/api/auth/uts/callback',
].map(path => {
  const rawPath = Array.from(path, char => `(?:${char}|%${char.charCodeAt(0).toString(16)})`).join(
    ''
  );
  return new RegExp(`^${rawPath}(?:/|%2f)*(?:\\?|$)`, 'i');
});

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  allowedDevOrigins: localNetworkDevOrigins,

  // Typechecking is enforced locally and in GitHub Actions CI. Hosted Vercel
  // builds only run after that gate and would otherwise repeat the same
  // single-threaded tsc pass in the deployment build.
  typescript: {
    ignoreBuildErrors: process.env.VERCEL === '1' || process.env.CI_SKIP_NEXT_TYPECHECK === '1',
  },

  // Both values MUST be set to the monorepo root and kept in sync.
  // `vercel build` sets NEXT_PRIVATE_OUTPUT_TRACE_ROOT to the project dir (apps/web)
  // as the default outputFileTracingRoot; if only turbopack.root is set, the two
  // values diverge and Next.js overrides turbopack.root with the wrong value,
  // causing "can't find next/package.json" errors.
  outputFileTracingRoot: monorepoRoot,
  turbopack: {
    root: monorepoRoot,
  },

  // packages/web-shared/src/lib/email.ts reads these at runtime.
  outputFileTracingIncludes: {
    '/**': [
      '../../config/env/*.yaml',
      '../../packages/web-shared/src/emails/*.html',
      '../../packages/web-shared/src/marketing-emails/*.html',
    ],
  },

  // The dev-tools indicator is a fixed overlay pinned to a viewport corner. On
  // phone-sized viewports (device runs) it covers the bottom-right of the page,
  // e.g. the final lines of the Terms paragraph. Hide it; compile and runtime
  // errors are still surfaced without the indicator.
  devIndicators: false,
  logging: {
    incomingRequests: {
      ignore: [/kfactory-auth/i, ...privateDevRequestPaths],
    },
  },

  // Matches the gateway routes' 1800s maxDuration. Next's default of 30s cuts off
  // AI gateway requests proxied to a local apps/ai-gateway. Vercel ignores this
  // and applies its own proxied-request timeout to external rewrites.
  experimental: {
    proxyTimeout: 1_800_000,
    // The Cloud Agent sandbox runs dev work under a memory cgroup whose cap is
    // far below the sandbox's MemTotal (e.g. 9 GiB cap, 12.5 GiB MemTotal).
    // Turbopack's `auto` eviction decides from OS memory-pressure feedback, so
    // it sees free memory the cgroup does not have and never evicts; the web
    // dev server then grows until it fills the cap and everything in the cgroup
    // stalls. The sandbox setup exports `full` to bound that; leaving it unset
    // elsewhere keeps Next's `auto` default.
    turbopackMemoryEviction: process.env.KILO_TURBOPACK_MEMORY_EVICTION || undefined,
  },

  async rewrites() {
    // beforeFiles rewrites run BEFORE filesystem routes are checked, so they
    // take precedence over filesystem routes.
    // See: https://nextjs.org/docs/app/api-reference/config/next-config-js/rewrites
    return {
      beforeFiles: [...buildAiGatewayRewrites(process.env), FOREIGN_RSC_REWRITE],
      afterFiles: [
        // /config.json is handled by src/app/config.json/route.ts which merges
        // Kilo-specific schema additions on top of the upstream opencode schema.
        // RFC 9728 §3.1 document for the web STS canary route. The path is the canary's own
        // resource path, so this rewrite serves only that resource; it must stay equal to
        // `STS_CANARY_WEB_METADATA_PATH` and `STS_CANARY_WEB_PATH` in `@kilocode/sts-contracts`
        // (parity-tested in src/lib/sts-canary-metadata.test.ts).
        {
          source: '/.well-known/oauth-protected-resource/api/internal/sts-canary',
          destination: '/api/internal/sts-canary/metadata',
        },
        {
          source: '/.well-known/appspecific/com.chrome.devtools.json',
          destination: '/api/chrome-devtools',
        },
      ],
      fallback: [],
    };
  },

  redirects: async () => {
    return [
      {
        source: '/cli/install',
        destination: 'https://raw.githubusercontent.com/Kilo-Org/kilo/refs/heads/dev/install',
        permanent: false,
      },
      {
        source: '/install',
        destination: 'https://kilo.ai/install',
        permanent: true,
      },
      {
        source: '/learn',
        destination: '/',
        permanent: true,
      },
      {
        source: '/welcome/landing',
        destination: '/get-started',
        permanent: true,
      },
      {
        source: '/organizations/:id/subscription',
        destination: '/organizations/:id/subscriptions',
        permanent: true,
      },
      {
        source: '/organizations/:id/usage',
        destination: '/organizations/:id/usage-details',
        permanent: true,
      },
      {
        source: '/admin/:tool(safety-identifiers|bulk-block|blacklisted-domains)',
        destination: '/admin/abuse?tool=:tool',
        permanent: false,
      },
    ];
  },

  // Security headers
  async headers() {
    return [
      {
        // Extensionless AASA file gets no inferred type; Apple requires application/json.
        source: '/.well-known/apple-app-site-association',
        headers: [{ key: 'Content-Type', value: 'application/json' }],
      },
      {
        // Extensionless AT Protocol DID document gets no inferred type; AT Protocol requires text/plain.
        source: '/.well-known/atproto-did',
        headers: [{ key: 'Content-Type', value: 'text/plain; charset=utf-8' }],
      },
      {
        source: '/api-docs/swagger-ui/:path*',
        missing: [{ type: 'header', key: 'rsc', value: '1' }],
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
        ],
      },
      {
        source: '/monaco-editor/:path*',
        missing: [{ type: 'header', key: 'rsc', value: '1' }],
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
        ],
      },
      {
        // Apply to all routes. Default `X-Frame-Options` and `Referrer-Policy` are set in
        // `src/proxy.ts` on the decoded pathname so percent-encoded auth/UTS aliases
        // (e.g. `/api/%61uth/callback/google`, `/pages-%61uth`) never inherit generic
        // `SAMEORIGIN` / `strict-origin-when-cross-origin` over a route's own headers.
        source: '/(.*)',
        headers: [
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=31536000; includeSubDomains',
          },
          {
            key: 'Cross-Origin-Opener-Policy',
            value: 'same-origin',
          },
          {
            key: 'X-XSS-Protection',
            value: '0',
          },
          {
            key: 'Permissions-Policy',
            value: 'geolocation=(self), camera=(), microphone=()',
          },
          {
            key: 'Cross-Origin-Resource-Policy',
            value: 'same-origin',
          },
          {
            key: 'Cross-Origin-Embedder-Policy-Report-Only',
            value: 'require-corp',
          },
        ],
      },
      {
        // Public profile avatars are embedded cross-origin (desktop/mobile/docs/clients);
        // override the global `/(.*)` `same-origin` CORP header.
        source: '/api/avatars/:id',
        headers: [{ key: 'Cross-Origin-Resource-Policy', value: 'cross-origin' }],
      },
      {
        // WebAuthn related origins are fetched cross-origin without credentials;
        // override the global `/(.*)` `same-origin` CORP header.
        source: '/.well-known/webauthn',
        headers: [{ key: 'Cross-Origin-Resource-Policy', value: 'cross-origin' }],
      },
      {
        // OAuth protected-resource metadata is fetched cross-origin by browser OAuth
        // clients; override the global `/(.*)` `same-origin` CORP header.
        source: '/.well-known/oauth-protected-resource',
        headers: [{ key: 'Cross-Origin-Resource-Policy', value: 'cross-origin' }],
      },
      {
        // Passkey endpoints are fetched cross-origin without credentials by password
        // managers; override the global `/(.*)` `same-origin` CORP header.
        source: '/.well-known/passkey-endpoints',
        headers: [{ key: 'Cross-Origin-Resource-Policy', value: 'cross-origin' }],
      },
      {
        source: '/s/:path*',
        headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }],
      },
      {
        source: '/auth/verify-magic-link',
        headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }],
      },
      {
        // The app shell's Continue page mints on a tap, so no page may frame it.
        source: '/app-shell/handoff/continue',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
        ],
      },
    ];
  },

  // discord.js uses optional native modules (zlib-sync, bufferutil, utf-8-validate)
  // that cannot be bundled by webpack. Mark them as external so Node.js resolves them at runtime.
  serverExternalPackages: [
    'discord.js',
    '@discordjs/ws',
    'zlib-sync',
    'bufferutil',
    'utf-8-validate',
  ],

  // This is required to support PostHog trailing slash API requests
  skipTrailingSlashRedirect: true,
  // Configure `pageExtensions` to include markdown and MDX files
  pageExtensions: ['js', 'jsx', 'md', 'mdx', 'ts', 'tsx'],

  // Configure webpack to suppress warnings
  webpack: config => {
    // Suppress webpack warnings for MDX loader
    config.infrastructureLogging = {
      level: 'error', // Only show errors, not warnings
    };

    // Surpress Sentry warnings on opentelemetry on build
    config.ignoreWarnings = [
      ...(config.ignoreWarnings || []),
      /Critical dependency: the request of a dependency is an expression/,
    ];

    return config;
  },

  images: {
    dangerouslyAllowSVG: true,
    contentDispositionType: 'attachment',
    contentSecurityPolicy: "default-src 'self'; script-src 'none'; sandbox;",
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'lh3.googleusercontent.com',
        port: '',
        pathname: '/*/**',
      },
      {
        protocol: 'https',
        hostname: 'avatars.githubusercontent.com',
        port: '',
        pathname: '/*/**',
      },
    ],
  },
};

const withMDX = createMDX({
  // Add markdown plugins here, as desired
  options: {
    remarkPlugins: [],
    rehypePlugins: [],
  },
});

const sentryConfig = {
  // https://docs.sentry.io/platforms/javascript/guides/nextjs/configuration/build/

  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: process.env.SENTRY_AUTH_TOKEN,

  // Only print logs for uploading source maps in CI
  silent: !process.env.CI,

  // Tree-shake Sentry debug statements to reduce bundle size
  bundleSizeOptimizations: {
    excludeDebugStatements: true,
  },

  telemetry: false,
};

const skipSentry = process.env.CI_SKIP_SENTRY === '1' && !process.env.SENTRY_AUTH_TOKEN;

export default withBundleAnalyzer(
  process.env.NODE_ENV === 'development' || skipSentry
    ? withMDX(nextConfig)
    : withSentryConfig(withMDX(nextConfig), sentryConfig)
);
