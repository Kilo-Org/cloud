import * as Sentry from '@sentry/nextjs';
import { RESTRICTED_DATA_COLLECTION } from '@kilocode/web-shared/lib/observability/sentry-data-collection';
import { scrubSentryBreadcrumb } from '@kilocode/web-shared/lib/observability/sentry-event-scrub';
import { scrubBrowserSentryEvent } from '@/lib/observability/sentry-browser';

const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

if (dsn) {
  Sentry.init({
    dsn,
    tracesSampleRate: 0,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    // SDK 11 replaced sendDefaultPii with dataCollection (userInfo/cookies off).
    dataCollection: RESTRICTED_DATA_COLLECTION,
    beforeSend: scrubBrowserSentryEvent,
    beforeBreadcrumb: scrubSentryBreadcrumb,
  });
}

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
