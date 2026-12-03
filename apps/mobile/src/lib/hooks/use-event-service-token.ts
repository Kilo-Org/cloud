import { useCallback } from 'react';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { EVENT_SCOPE } from '@/lib/auth/uts-config';
import { EVENT_SERVICE_URL } from '@/lib/config';

export function useEventServiceTokenGetter(): () => Promise<string> {
  return useCallback(async () => {
    const epoch = currentAuthEpoch();
    // Resolve the native credential store only when a UTS request is sent.
    const { mobileAccessToken } = await import('@/lib/auth/uts-session');
    const origin = EVENT_SERVICE_URL.replace(/^ws(?=s?:)/, 'http');
    return mobileAccessToken(EVENT_SCOPE, origin, epoch);
  }, []);
}
