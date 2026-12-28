'use client';

import posthog from 'posthog-js';
import { useEffect } from 'react';
import { usePostHog } from 'posthog-js/react';

const REDIRECT_URL = 'https://marketplace.visualstudio.com/items?itemName=kilocode.kilo-code';

// Keep this route's cold-load redirect capture synchronous while the shared provider loads the
// SDK lazily for every other route.
const eagerGlobal = globalThis as typeof globalThis & {
  __KILO_EAGER_POSTHOG__?: typeof posthog;
};
eagerGlobal.__KILO_EAGER_POSTHOG__ = posthog;

export default function VSCodeMarketplaceRedirectPage() {
  const posthog = usePostHog();

  useEffect(() => {
    let cancelled = false;

    // Defer to a microtask so the parent PostHogProvider's initialization effect runs first on
    // cold loads, while avoiding any timer delay before navigation.
    queueMicrotask(() => {
      if (cancelled) return;

      // Use sendBeacon so the capture is dispatched immediately and survives the redirect.
      posthog?.capture(
        'vscode_marketplace_redirect',
        { source: 'vscode-marketplace-page' },
        { transport: 'sendBeacon', send_instantly: true }
      );

      window.location.replace(REDIRECT_URL);
    });

    return () => {
      cancelled = true;
    };
  }, [posthog]);

  // Optionally, render a fallback/loading state
  return <div style={{ textAlign: 'center', marginTop: '2rem' }}>Redirecting...</div>;
}
