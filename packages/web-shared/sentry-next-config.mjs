import { withSentryConfig } from '@sentry/nextjs/config';

export function withKiloSentryConfig(nextConfig, env = process.env) {
  const skipSentry = env.CI_SKIP_SENTRY === '1' && !env.SENTRY_AUTH_TOKEN;

  if (env.NODE_ENV === 'development' || skipSentry) {
    return nextConfig;
  }

  return withSentryConfig(nextConfig, {
    org: env.SENTRY_ORG,
    project: env.SENTRY_PROJECT,
    authToken: env.SENTRY_AUTH_TOKEN,

    // Only print logs for uploading source maps in CI
    silent: !env.CI,

    // Tree-shake Sentry debug statements to reduce bundle size
    bundleSizeOptimizations: {
      excludeDebugStatements: true,
    },

    telemetry: false,
  });
}
