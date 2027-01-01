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
  const viewerAttempt = utsStatus?.viewerAttempt;
  const viewerSession = utsStatus?.viewerSession;
  const retireRef = useRef(retire);
  const previousIdentityRef = useRef<{ key: string; established: boolean } | null>(null);
  const skipInitial = options?.skipInitial === true;
  useLayoutEffect(() => {
    retireRef.current = retire;
  });
  useLayoutEffect(() => {
    if (skipInitial) {
      const key = JSON.stringify([
        status,
        kiloUserId ?? null,
        viewerAttempt ?? null,
        viewerSession ?? null,
      ]);
      const established = kiloUserId !== undefined || viewerSession != null;
      const previous = previousIdentityRef.current;
      if (previous !== null && previous.key !== key && previous.established) {
        retireRef.current();
      }
      previousIdentityRef.current = { key, established };
    } else {
      retireRef.current();
    }
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (isPeerSignOutNotice(event.key, event.newValue)) retireRef.current();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [status, kiloUserId, viewerAttempt, viewerSession, skipInitial]);
}
