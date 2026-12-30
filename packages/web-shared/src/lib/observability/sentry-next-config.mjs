import { withSentryConfig } from '@sentry/nextjs/config';

/**
 * Wrap a Next.js config with Sentry build options unless running locally in
 * development or skipping Sentry in CI without an auth token. Reads
 * `process.env` on each call so tests and repeated imports observe current values.
 */
export function applySentryConfig(nextConfig) {
  const skipSentry = process.env.CI_SKIP_SENTRY === '1' && !process.env.SENTRY_AUTH_TOKEN;
  if (process.env.NODE_ENV === 'development' || skipSentry) {
    return nextConfig;
  }

  return withSentryConfig(nextConfig, {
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
  });
}
