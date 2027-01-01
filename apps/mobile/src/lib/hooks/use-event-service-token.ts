import { audienceOfScope, resourceOriginOf } from '@kilocode/uts-contracts';
import { useCallback } from 'react';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { EVENT_SCOPE, mobileUtsConfig } from '@/lib/auth/uts-config';
import { EVENT_SERVICE_URL } from '@/lib/config';

const EVENT_SERVICE_AUDIENCE = audienceOfScope(EVENT_SCOPE);

/**
 * The HTTP origin a configured Event Service URL names, or null when it is not an `http:`/`https:`/
 * `ws:`/`wss:` URL. The resource indicator is the service's HTTP origin, so the upgrade or request
 * and the token name one service.
 */
function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function eventServiceHttpOrigin(value: string): string | null {
  const parsed = parseUrl(value);
  if (parsed === null) {
    return null;
  }
  if (parsed.protocol === 'ws:') {
    return `http://${parsed.host}`;
  }
  if (parsed.protocol === 'wss:') {
    return `https://${parsed.host}`;
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return parsed.origin;
  }
  return null;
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
