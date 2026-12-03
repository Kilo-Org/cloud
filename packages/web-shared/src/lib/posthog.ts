import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { PostHog } from 'posthog-node';

let instance: PostHog | null = null;

export default function PostHogClient(): Pick<
  PostHog,
  'capture' | 'isFeatureEnabled' | 'getFeatureFlag' | 'getFeatureFlagPayload' | 'debug' | 'alias'
> {
  if (instance) return instance;

  const key = getEnvVariable('NEXT_PUBLIC_POSTHOG_KEY') ?? '';
  const isProduction = process.env.NODE_ENV === 'production';
  if (!isProduction) {
    return {
      capture: () => {},
      isFeatureEnabled: async () => false,
      getFeatureFlag: async () => undefined,
      getFeatureFlagPayload: async () => undefined,
      debug: () => {},
      alias: () => {},
    };
  }
  // Single shared PostHog client for the process.
  instance = new PostHog(key, {
    host: 'https://us.i.posthog.com',
    flushAt: 1,
    flushInterval: 0,
    // A flag read is bounded at its caller in `posthog-feature-flags.ts`; this
    // closes the request of an abandoned read instead of letting it hold a
    // socket for the SDK's own default (its stateful client defaults to 10000
    // ms; the stateless default is 3000 ms). It does not affect event sends.
    featureFlagsRequestTimeoutMs: 2_000,
  });

  return instance;
}

/**
 * Flushes buffered events. A no-op outside production, where no shared
 * instance exists, so callers can always await it.
 */
export async function flushPostHog(): Promise<void> {
  if (!instance) {
    return;
  }
  await instance.flush();
}

export async function shutdownPosthog(): Promise<void> {
  if (instance) {
    await instance.shutdown();
    instance = null;
  }
}
