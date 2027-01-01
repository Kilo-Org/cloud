'use client';

import { useSyncExternalStore } from 'react';

function subscribeToLocation(onStoreChange: () => void): () => void {
  window.addEventListener('popstate', onStoreChange);
  return () => window.removeEventListener('popstate', onStoreChange);
}

function getLocationPathname(): string | undefined {
  return typeof window !== 'undefined' && window.location ? window.location.pathname : undefined;
}

function getServerLocationPathname(): undefined {
  return undefined;
}

/**
 * Read the current browser location pathname on the client without reading
 * browser globals during render. Next.js's usePathname() can report
 * /_not-found inside a notFound() boundary, so the app shell uses this as a
 * fallback to keep organization context aligned with the actual URL. Returns
 * undefined during SSR and hydration so server markup stays stable.
 */
export function useBrowserPathname(): string | undefined {
  return useSyncExternalStore(subscribeToLocation, getLocationPathname, getServerLocationPathname);
}
