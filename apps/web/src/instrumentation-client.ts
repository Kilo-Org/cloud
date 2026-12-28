import * as Sentry from '@sentry/nextjs';
import {
  attachSentryBaseHooks,
  createSentryBaseOptions,
} from '@kilocode/web-shared/lib/observability/sentry-base-options';
import {
  scrubBrowserSentryBreadcrumb,
  scrubBrowserSentryEvent,
} from '@/lib/observability/sentry-browser';

// Keep direct env member access so Next.js can inline it in the client bundle.
if (process.env.NEXT_PUBLIC_SENTRY_DSN && process.env.NODE_ENV !== 'development') {
  const client = Sentry.init({
    ...createSentryBaseOptions(),
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    beforeSend: scrubBrowserSentryEvent,
    // Overrides the base scrubber: navigation breadcrumb URLs also drop query and fragment.
    beforeBreadcrumb: scrubBrowserSentryBreadcrumb,
  });
  attachSentryBaseHooks(client);
}

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
