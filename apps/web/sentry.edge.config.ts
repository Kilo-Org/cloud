// This file configures the initialization of Sentry for edge features (middleware, edge routes, and so on).
// The config you add here will be used whenever one of the edge features is loaded.
// Note that this config is unrelated to the Vercel Edge Runtime and is also required when running locally.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/
// But note tricky corner cases using vercel otel with sentry:
// https://docs.sentry.io/platforms/javascript/guides/nextjs/opentelemetry/custom-setup/

import { init } from '@sentry/nextjs';
import { scrubSentryEvent } from '@kilocode/web-shared/lib/observability/sentry-event-scrub';
import {
  attachSentryBaseHooks,
  createSentryBaseOptions,
} from '@kilocode/web-shared/lib/observability/sentry-base-options';

if (process.env.NODE_ENV !== 'development') {
  const client = init({
    ...createSentryBaseOptions(),

    // No consoleLoggingIntegration, for the reason given in initServerSentry.

    beforeSend: scrubSentryEvent,
  });
  attachSentryBaseHooks(client);
}
