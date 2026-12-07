import { useCallback } from 'react';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { EVENT_SCOPE } from '@/lib/auth/uts-config';
import { EVENT_SERVICE_URL } from '@/lib/config';

/** The Event Service carries no cached credential: every connection asks for a fresh token. */
export function clearEventServiceTokenCache(): void {
  // The UTS access token lives in the grant store and expires on its own.
}

export function useEventServiceTokenGetter(): () => Promise<string> {
  return useCallback(async () => {
    const epoch = currentAuthEpoch();
    // The Event Service origin is the HTTP spelling of its WebSocket URL.
    const origin = EVENT_SERVICE_URL.replace(/^ws(?=s?:)/, 'http');
    const { mobileAccessToken } = await import('@/lib/auth/uts-session');
    return mobileAccessToken(EVENT_SCOPE, origin, epoch);
  }, []);
}
