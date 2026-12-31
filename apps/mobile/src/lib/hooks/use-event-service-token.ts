import { audienceOfScope, resourceOriginOf } from '@kilocode/uts-contracts';
import { useCallback } from 'react';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { EVENT_SCOPE, mobileUtsConfig } from '@/lib/auth/uts-config';
import { EVENT_SERVICE_URL } from '@/lib/config';

const EVENT_SERVICE_AUDIENCE = audienceOfScope(EVENT_SCOPE);

/**
 * The HTTP origin a configured WebSocket URL names, or null when it is not a `ws:`/`wss:` URL.
 * The resource indicator is the service's HTTP origin, so the upgrade and the token name one
 * service.
 */
function websocketHttpOrigin(value: string): string | null {
  if (!value.startsWith('ws://') && !value.startsWith('wss://')) {
    return null;
  }
  try {
    const http = value.replace(/^wss:\/\//, 'https://').replace(/^ws:\/\//, 'http://');
    return new URL(http).origin;
  } catch {
    return null;
  }
}

export function useEventServiceTokenGetter(): () => Promise<string> {
  return useCallback(async () => {
    const epoch = currentAuthEpoch();
    const origin = resourceOriginOf(mobileUtsConfig().environment, EVENT_SERVICE_AUDIENCE);
    if (origin === null || websocketHttpOrigin(EVENT_SERVICE_URL) !== origin) {
      throw new MobileUtsError('resource_not_available');
    }
    const { mobileAccessToken } = await import('@/lib/auth/uts-session');
    return mobileAccessToken(EVENT_SCOPE, origin, epoch);
  }, []);
}
