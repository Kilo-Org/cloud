'use client';

import { useLayoutEffect, useRef } from 'react';
import { useBrowserViewer, useUtsBrowserStatus } from '@/components/auth/UtsSessionProvider';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';

/**
 * Runs `retire` when the signed-in viewer changes and when another tab signs out,
 * so a typed secret never outlives the person who typed it. It runs before paint,
 * so the next viewer never sees the draft.
 *
 * Pass `skipInitial` to skip the mount call and the first viewer resolution, so a
 * form seeded from saved data is not cleared when the session finishes loading.
 * Later viewer changes and peer sign-out notices still retire the draft.
 */
export function useRetireSecretDrafts(
  retire: () => void,
  options?: { skipInitial?: boolean }
): void {
  const { status, kiloUserId } = useBrowserViewer();
  const utsStatus = useUtsBrowserStatus();
  const viewerSession = utsStatus?.viewerSession;
  const retireRef = useRef(retire);
  const previousIdentityRef = useRef<{ status: string; resolvedKey: string | null } | null>(null);
  const skipInitial = options?.skipInitial === true;
  useLayoutEffect(() => {
    retireRef.current = retire;
  });
  useLayoutEffect(() => {
    if (skipInitial) {
      // A resolved identity is the viewer account bound to the session. While a session
      // refetch is unavailable the provider keeps the authenticated status but drops the
      // viewer fields; that unresolved state must not retire a draft typed by the same viewer.
      const resolvedKey =
        kiloUserId === undefined ? null : JSON.stringify([kiloUserId, viewerSession ?? null]);
      const signedOut = status === 'unauthenticated';
      const previous = previousIdentityRef.current;
      if (previous !== null) {
        if (signedOut) {
          if (previous.status === 'authenticated' || previous.resolvedKey !== null) {
            retireRef.current();
          }
        } else if (
          resolvedKey !== null &&
          previous.resolvedKey !== null &&
          previous.resolvedKey !== resolvedKey
        ) {
          retireRef.current();
        }
      }
      previousIdentityRef.current = {
        status,
        resolvedKey: resolvedKey ?? (signedOut ? null : (previous?.resolvedKey ?? null)),
      };
    } else {
      retireRef.current();
    }
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (isPeerSignOutNotice(event.key, event.newValue)) retireRef.current();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [status, kiloUserId, viewerSession, skipInitial]);
}
