'use client';

import posthog from 'posthog-js';
import { PostHogProvider as PHProvider, usePostHog } from 'posthog-js/react';
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';
import { Suspense, useEffect, useRef } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import {
  isSharedSessionPath,
  sanitizeAnalyticsUrl,
} from '@kilocode/web-shared/lib/sanitize-analytics-url';
import { sanitizePostHogEvent } from '@/lib/posthog-event-sanitizer';
import {
  shouldDisablePostHog,
  shouldDisableSessionRecording,
} from '@/lib/posthog-session-recording';

export function PostHogProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const initialPathnameRef = useRef(pathname);
  const hasNavigatedRef = useRef(false);
  const initializedRef = useRef(false);
  const windowPathname =
    typeof window !== 'undefined' && window.location ? window.location.pathname : undefined;
  if (pathname !== initialPathnameRef.current) {
    hasNavigatedRef.current = true;
  }
  const isRestricted =
    shouldDisablePostHog(pathname ?? '') ||
    (!hasNavigatedRef.current &&
      windowPathname !== undefined &&
      shouldDisablePostHog(windowPathname));
  const restrictedRef = useRef(isRestricted);
  restrictedRef.current = isRestricted;

  useEffect(() => {
    if (isRestricted) {
      if (initializedRef.current) {
        posthog.stopSessionRecording();
        posthog.set_config({ disable_session_recording: true });
      }
      return;
    }
    if (initializedRef.current) return;

    const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;
    const isProduction = process.env.NODE_ENV === 'production';

    if (!key) {
      console.error('PostHog Disabled! - PostHog key is not defined');
      return;
    }

    initializedRef.current = true;

    // Use a fake token for non-production environments as recommended by PostHog
    const token = isProduction ? key : 'fake-token';

    posthog.init(token, {
      session_recording: { maskAllInputs: true, maskTextSelector: '*' },
      api_host: 'https://e.kilo.ai',
      ui_host: 'https://us.posthog.com',
      disable_web_experiments: true,
      capture_pageview: false, // We capture pageviews manually
      capture_pageleave: true, // Enable pageleave capture
      disable_session_recording: shouldDisableSessionRecording(window.location.pathname),
      before_send: event => (restrictedRef.current ? null : sanitizePostHogEvent(event)),
      loaded: function (ph) {
        if (!isProduction) {
          // Opt out of capturing in non-production environments
          ph.opt_out_capturing();
          ph.set_config({ disable_session_recording: true });
          console.log('PostHog capturing disabled in non-production environment');
        }
      },
    });
    window.posthog = posthog; // Reveal PostHog object globally
    if (process.env.NEXT_PUBLIC_POSTHOG_DEBUG) {
      posthog.debug(true);
    } else if (localStorage.getItem('ph_debug')) {
      posthog.debug(false);
    }
  }, [isRestricted]);

  if (isRestricted) {
    return <>{children}</>;
  }

  return (
    <PHProvider client={posthog}>
      <IdentifyUser />
      <SuspendedPostHogPageView />
      {children}
    </PHProvider>
  );
}

function PostHogPageView() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const posthog = usePostHog();

  useEffect(() => {
    if (!pathname || !posthog) return;
    if (shouldDisableSessionRecording(pathname)) {
      posthog.stopSessionRecording();
    }
    if (isSharedSessionPath(pathname)) return;
    const url = sanitizeAnalyticsUrl(window.origin, pathname, searchParams.toString());
    posthog.capture('$pageview', { $current_url: url });
  }, [pathname, searchParams, posthog]);

  return null;
}

function SuspendedPostHogPageView() {
  return (
    <Suspense fallback={null}>
      <PostHogPageView />
    </Suspense>
  );
}

function IdentifyUser() {
  const posthog = usePostHog();
  const { status, email, name } = useBrowserViewer();
  const previousStatusRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    // Check if posthog is loaded before using it
    if (!posthog || !posthog.__loaded) return;

    const previousStatus = previousStatusRef.current;

    if (status === 'authenticated' && email) {
      // identify links the anonymous ID and reloads flags when the identity changes.
      posthog.identify(email, { email, name });
    } else if (status === 'unauthenticated' && previousStatus === 'authenticated') {
      // Reset PostHog identification only when transitioning from authenticated to unauthenticated (logout)
      posthog.reset();
    }

    // Update the previous status for the next render
    previousStatusRef.current = status;
  }, [email, name, status, posthog]);

  return null; // This component doesn't render anything
}
