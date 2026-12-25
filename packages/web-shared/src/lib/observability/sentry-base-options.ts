// Runtime-neutral Sentry initialization policy shared by the Node.js server,
// edge and browser initializers. The browser overrides `beforeBreadcrumb` to
// also strip URL query strings and fragments. Keep this module edge- and
// browser-safe: SDK imports stay type-only and no Node builtins are imported.

import { RESTRICTED_DATA_COLLECTION } from '@kilocode/web-shared/lib/observability/sentry-data-collection';
import {
  dropTraceTransactionName,
  scrubSentryBreadcrumb,
} from '@kilocode/web-shared/lib/observability/sentry-event-scrub';

export function createSentryBaseOptions() {
  return {
    dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
    // Tracing is off: the sampler outranks a sampled sentry-trace header, and
    // spans stream by default and skip beforeSend, so every span name is ignored.
    tracesSampleRate: 0,
    tracesSampler: () => 0,
    ignoreSpans: [/.*/],
    debug: false,
    normalizeDepth: 5,
    // SDK 11 attaches a synthetic stack trace to captureMessage events by default,
    // splitting every existing message issue into new ones.
    attachStacktrace: false,
    dataCollection: RESTRICTED_DATA_COLLECTION,
    // The same scrubbing policy in every runtime.
    beforeBreadcrumb: scrubSentryBreadcrumb,
  };
}

type CreateDscClient = {
  on?: (hook: 'createDsc', callback: typeof dropTraceTransactionName) => void;
};

// The SDK copies the root span name into trace and baggage headers, which never
// run beforeSend; tracing is off, so no sampling decision reads it.
export function attachSentryBaseHooks(client: CreateDscClient | undefined): void {
  client?.on?.('createDsc', dropTraceTransactionName);
}
