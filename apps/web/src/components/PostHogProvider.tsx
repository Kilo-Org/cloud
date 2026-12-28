'use client';

import type posthog from 'posthog-js';
import { PostHogProvider as PHProvider, usePostHog } from 'posthog-js/react';
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';
import { Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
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

type PostHogClient = typeof posthog;
type FeatureFlagCallback = Parameters<PostHogClient['onFeatureFlags']>[0];

const QUEUED_METHODS = new Set([
  'alias',
  'capture',
  'debug',
  'group',
  'identify',
  'opt_in_capturing',
  'opt_out_capturing',
  'register',
  'register_once',
  'reloadFeatureFlags',
  'reset',
  'set',
  'set_config',
  'set_once',
  'setPersonProperties',
  'startSessionRecording',
  'stopSessionRecording',
  'unregister',
  'unset',
]);

type QueuedCall = { method: string; args: unknown[] };

const MAX_QUEUED_CALLS = 100;

type DeferredPostHogClient = {
  facade: PostHogClient;
  attach: (client: PostHogClient) => void;
  disable: () => void;
  getClient: () => PostHogClient | null;
  setRestricted: (restricted: boolean) => void;
};

function getEagerPostHogClient(): PostHogClient | undefined {
  return (globalThis as typeof globalThis & { __KILO_EAGER_POSTHOG__?: PostHogClient })
    .__KILO_EAGER_POSTHOG__;
}

function subscribeToWindowLocation(onStoreChange: () => void): () => void {
  window.addEventListener('popstate', onStoreChange);
  return () => window.removeEventListener('popstate', onStoreChange);
}

function getWindowLocationPathname(): string | undefined {
  return typeof window !== 'undefined' && window.location ? window.location.pathname : undefined;
}

function getServerWindowLocationPathname(): string | undefined {
  return undefined;
}

function createDeferredPostHogClient(): DeferredPostHogClient {
  let client: PostHogClient | null = null;
  let restricted = false;
  let disabled = false;
  let queue: QueuedCall[] = [];
  const flagListeners = new Set<FeatureFlagCallback>();
  const flagUnsubscribers = new Map<FeatureFlagCallback, () => void>();

  const onFeatureFlags: PostHogClient['onFeatureFlags'] = callback => {
    if (client) return client.onFeatureFlags(callback);
    flagListeners.add(callback);
    return () => {
      flagListeners.delete(callback);
      flagUnsubscribers.get(callback)?.();
      flagUnsubscribers.delete(callback);
    };
  };

  const facade = new Proxy({} as PostHogClient, {
    get(_target, property) {
      if (property === 'then') return undefined;
      if (property === '__loaded') return client ? client.__loaded : false;
      if (property === 'onFeatureFlags') return onFeatureFlags;
      if (client) {
        const value: unknown = Reflect.get(client, property, client);
        return typeof value === 'function' ? value.bind(client) : value;
      }
      if (typeof property === 'string' && QUEUED_METHODS.has(property)) {
        return (...args: unknown[]) => {
          if (restricted || disabled) return;
          if (queue.length >= MAX_QUEUED_CALLS) return;
          queue.push({ method: property, args });
        };
      }
      if (
        property === 'getFeatureFlag' ||
        property === 'getFeatureFlagPayload' ||
        property === 'getFeatureFlagResult' ||
        property === 'isFeatureEnabled' ||
        property === 'get_property' ||
        property === 'get_distinct_id' ||
        property === 'get_session_id'
      ) {
        return () => undefined;
      }
      if (property === 'getActiveFlags' || property === 'getSurveys') return () => [];
      if (property === 'getGroups') return () => ({});
      return undefined;
    },
  });

  return {
    facade,
    disable: () => {
      disabled = true;
      queue = [];
    },
    getClient: () => client,
    setRestricted: nextRestricted => {
      if (restricted && !nextRestricted) {
        disabled = false;
      }
      restricted = nextRestricted;
      if (restricted) queue = [];
    },
    attach: nextClient => {
      if (client) return;
      const attached = nextClient;
      client = attached;
      disabled = false;
      const pending = queue;
      queue = [];
      for (const listener of flagListeners) {
        const result: unknown = attached.onFeatureFlags(listener);
        if (typeof result === 'function') {
          flagUnsubscribers.set(listener, result as () => void);
        }
      }
      for (const { method, args } of pending) {
        const target: unknown = Reflect.get(attached, method, attached);
        if (typeof target === 'function') {
          try {
            (target as (...callArgs: unknown[]) => unknown).apply(attached, args);
          } catch (error) {
            console.error('PostHog deferred call failed', error);
          }
        }
      }
    },
  };
}

export function PostHogProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const initialPathnameRef = useRef(pathname);
  const pathnameRef = useRef(pathname);
  const hasNavigatedRef = useRef(false);
  const initializedRef = useRef(false);
  const loadingRef = useRef(false);
  const mountedRef = useRef(false);
  const deferredRef = useRef<DeferredPostHogClient | null>(null);
  if (!deferredRef.current) {
    deferredRef.current = createDeferredPostHogClient();
  }
  const deferred = deferredRef.current;
  const [posthogLoaded, setPosthogLoaded] = useState(false);
  const [sdkAttached, setSdkAttached] = useState(false);
  const windowPathname = useSyncExternalStore(
    subscribeToWindowLocation,
    getWindowLocationPathname,
    getServerWindowLocationPathname
  );
  if (pathname !== initialPathnameRef.current) {
    hasNavigatedRef.current = true;
  }
  pathnameRef.current = pathname;
  const isRestricted =
    shouldDisablePostHog(pathname ?? '') ||
    (!hasNavigatedRef.current &&
      windowPathname !== undefined &&
      shouldDisablePostHog(windowPathname));
  const restrictedRef = useRef(isRestricted);
  restrictedRef.current = isRestricted;
  deferred.setRestricted(isRestricted);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (isRestricted) {
      if (initializedRef.current) {
        deferred.getClient()?.stopSessionRecording();
        deferred.getClient()?.set_config({ disable_session_recording: true });
      }
      return;
    }
    if (initializedRef.current || loadingRef.current) return;

    const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;
    const isProduction = process.env.NODE_ENV === 'production';

    if (!key) {
      deferred.disable();
      console.error('PostHog Disabled! - PostHog key is not defined');
      return;
    }

    loadingRef.current = true;

    // Use a fake token for non-production environments as recommended by PostHog
    const token = isProduction ? key : 'fake-token';

    const initialize = async () => {
      try {
        let ph = getEagerPostHogClient();
        if (!ph) {
          const sdk = await import('posthog-js');
          ph = sdk.default;
        }
        if (!mountedRef.current) {
          loadingRef.current = false;
          return;
        }
        const latestPathname = pathnameRef.current ?? '';
        const browserPathname =
          !hasNavigatedRef.current && typeof window !== 'undefined' && window.location
            ? window.location.pathname
            : undefined;
        if (
          restrictedRef.current ||
          shouldDisablePostHog(latestPathname) ||
          (browserPathname !== undefined && shouldDisablePostHog(browserPathname))
        ) {
          loadingRef.current = false;
          return;
        }

        initializedRef.current = true;
        ph.init(token, {
          session_recording: { maskAllInputs: true, maskTextSelector: '*' },
          api_host: 'https://e.kilo.ai',
          ui_host: 'https://us.posthog.com',
          disable_web_experiments: true,
          capture_pageview: false, // We capture pageviews manually
          capture_pageleave: true, // Enable pageleave capture
          disable_session_recording: shouldDisableSessionRecording(
            latestPathname ||
              (typeof window !== 'undefined' && window.location ? window.location.pathname : '')
          ),
          before_send: event => (restrictedRef.current ? null : sanitizePostHogEvent(event)),
          loaded: function (loadedClient) {
            setPosthogLoaded(true);
            if (!isProduction) {
              // Opt out of capturing in non-production environments
              loadedClient.opt_out_capturing();
              loadedClient.set_config({ disable_session_recording: true });
              console.log('PostHog capturing disabled in non-production environment');
            }
          },
        });
        deferred.attach(ph);
        setSdkAttached(true);
        if (typeof window !== 'undefined') {
          window.posthog = ph; // Reveal PostHog object globally
        }
        if (process.env.NEXT_PUBLIC_POSTHOG_DEBUG) {
          ph.debug(true);
        } else if (localStorage.getItem('ph_debug')) {
          ph.debug(false);
        }
      } catch (error) {
        initializedRef.current = false;
        loadingRef.current = false;
        deferred.disable();
        console.error('PostHog Disabled! - failed to load PostHog', error);
      }
    };

    void initialize();
  }, [deferred, isRestricted]);

  return (
    <PHProvider client={deferred.facade}>
      {!isRestricted && <IdentifyUser posthogLoaded={posthogLoaded} sdkAttached={sdkAttached} />}
      {!isRestricted && <SuspendedPostHogPageView />}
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

function IdentifyUser({
  posthogLoaded,
  sdkAttached,
}: {
  posthogLoaded: boolean;
  sdkAttached: boolean;
}) {
  const posthog = usePostHog();
  const { status, kiloUserId } = useBrowserViewer();
  const previousStatusRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    // Check if posthog is loaded before using it
    if (!posthog || !posthog.__loaded) return;

    const previousStatus = previousStatusRef.current;
    const persistedIdentified = posthog.get_property('$user_state') === 'identified';

    if (status === 'authenticated' && kiloUserId) {
      // identify links the anonymous ID and reloads flags when the identity changes.
      posthog.identify(kiloUserId);
    } else if (
      status === 'unauthenticated' &&
      (previousStatus === 'authenticated' || persistedIdentified)
    ) {
      // Reset PostHog identification on logout and when a fresh page still holds a persisted
      // identified state from before a full-page sign-out. Anonymous visitors are left alone.
      posthog.reset();
    }

    // Update the previous status for the next render
    previousStatusRef.current = status;
  }, [kiloUserId, status, posthog, posthogLoaded, sdkAttached]);

  return null; // This component doesn't render anything
}
