import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { PostHog } from 'posthog-node';

declare global {
  // Test setup closes the shared client only when one exists, without importing
  // posthog-node into suites that never initialize PostHog.
  var __kilocodePosthogShutdown: (() => Promise<void>) | undefined;
}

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
      getFeatureFlagPayload: async () => null,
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
  globalThis.__kilocodePosthogShutdown = shutdownPosthog;

  return instance;
}

export type PostHogBatchEvent = {
  distinctId: string;
  event: string;
  properties?: Record<string, unknown>;
  uuid?: string;
};

/**
 * Sends a batch of events with one isolated client so they are delivered in a
 * single `/batch/` HTTP flush. `flushAt` is kept above the batch size so
 * `capture()` never starts an unawaited background flush; the awaited flush
 * below is the only delivery attempt. A no-op outside production or for an
 * empty batch, so callers can always await it.
 */
export async function capturePostHogBatch(events: readonly PostHogBatchEvent[]): Promise<void> {
  if (events.length === 0 || process.env.NODE_ENV !== 'production') {
    return;
  }

  const key = getEnvVariable('NEXT_PUBLIC_POSTHOG_KEY') ?? '';
  const client = new PostHog(key, {
    host: 'https://us.i.posthog.com',
    flushAt: events.length + 1,
    flushInterval: 0,
    featureFlagsRequestTimeoutMs: 2_000,
  });

  // posthog-node 6 reports delivery failures on the client's `'error'` event
  // instead of rejecting `flush()`. Capture it so callers still see failures.
  let deliveryError: unknown;
  const unsubscribe = client.on('error', error => {
    deliveryError ??= error;
  });

  try {
    for (const event of events) {
      client.capture(event);
    }
    await client.flush();
  } finally {
    // Release the isolated client's resources without masking a flush error.
    await client.shutdown().catch(() => undefined);
    unsubscribe();
  }

  if (deliveryError !== undefined) {
    throw deliveryError;
  }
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
  if (globalThis.__kilocodePosthogShutdown === shutdownPosthog) {
    globalThis.__kilocodePosthogShutdown = undefined;
  }
}
