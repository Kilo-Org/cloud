import * as Sentry from '@sentry/nextjs';
import { RESTRICTED_DATA_COLLECTION } from '@kilocode/web-shared/lib/observability/sentry-data-collection';
import { dropTraceTransactionName } from '@kilocode/web-shared/lib/observability/sentry-event-scrub';
import {
  scrubBrowserSentryBreadcrumb,
  scrubBrowserSentryEvent,
} from '@/lib/observability/sentry-browser';

const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

if (dsn && process.env.NODE_ENV !== 'development') {
  const client = Sentry.init({
    dsn,
    tracesSampleRate: 0,
    tracesSampler: () => 0,
    ignoreSpans: [/.*/],
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    debug: false,
    normalizeDepth: 5,
    attachStacktrace: false,
    // SDK 11 replaced sendDefaultPii with dataCollection (userInfo/cookies off).
    dataCollection: RESTRICTED_DATA_COLLECTION,
    beforeSend: scrubBrowserSentryEvent,
    beforeBreadcrumb: scrubBrowserSentryBreadcrumb,
  });
  client?.on('createDsc', dropTraceTransactionName);
}

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
