import { audienceOfScope, resourceOriginOf } from '@kilocode/uts-contracts';
import { useCallback } from 'react';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { EVENT_SCOPE, mobileUtsConfig } from '@/lib/auth/uts-config';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { EVENT_SERVICE_URL } from '@/lib/config';

const EVENT_SERVICE_AUDIENCE = audienceOfScope(EVENT_SCOPE);

/**
 * The HTTP origin a configured Event Service websocket URL names, or null when the value is not a
 * bare origin (mapped `ws://` to `http://` and `wss://` to `https://` first).
 */
function eventServiceHttpOrigin(value: string): string | null {
  try {
    const http = value.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
    const url = new URL(http);
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.pathname !== '/' ||
      url.search !== '' ||
      url.hash !== '' ||
      url.username !== '' ||
      url.password !== ''
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function useEventServiceTokenGetter(): () => Promise<string> {
  return useCallback(async () => {
    const epoch = currentAuthEpoch();
    const origin = resourceOriginOf(mobileUtsConfig().environment, EVENT_SERVICE_AUDIENCE);
    if (origin === null || eventServiceHttpOrigin(EVENT_SERVICE_URL) !== origin) {
      throw new MobileUtsError('resource_not_available');
    }
    const { mobileAccessToken } = await import('@/lib/auth/uts-session');
    return mobileAccessToken(EVENT_SCOPE, origin, epoch);
  }, []);
}
