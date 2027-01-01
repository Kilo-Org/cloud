'use client';

import { useLayoutEffect, useRef } from 'react';
import { useBrowserViewer, useUtsBrowserStatus } from '@/components/auth/UtsSessionProvider';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';

/**
 * Runs `retire` when the signed-in viewer changes and when another tab signs out,
 * so a typed secret never outlives the person who typed it. It runs before paint,
 * so the next viewer never sees the draft.
 */
export function useRetireSecretDrafts(retire: () => void): void {
  const { status, kiloUserId } = useBrowserViewer();
  const utsStatus = useUtsBrowserStatus();
  const viewerAttempt = utsStatus?.viewerAttempt;
  const viewerSession = utsStatus?.viewerSession;
  const retireRef = useRef(retire);
  useLayoutEffect(() => {
    retireRef.current = retire;
  });
  useLayoutEffect(() => {
    retireRef.current();
    const onStorage = (event: StorageEvent) => {
      if (isPeerSignOutNotice(event.key, event.newValue)) retireRef.current();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [status, kiloUserId, viewerAttempt, viewerSession]);
}
