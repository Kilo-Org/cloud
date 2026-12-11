import { audienceOfScope, resourceOriginOf } from '@kilocode/uts-contracts';

import { SESSION_SYNC_URL } from '@/lib/config';
import { mobileAccessToken } from './uts-session';
import { mobileUtsConfig, SESSION_SYNC_SCOPE } from './uts-config';
import { MobileUtsError } from './uts-error';

const SESSION_SYNC_AUDIENCE = audienceOfScope(SESSION_SYNC_SCOPE);

/** The Session Sync origin the selected environment registers, or null when it names none. */
function sessionSyncResourceOrigin(): string | null {
  return resourceOriginOf(mobileUtsConfig().environment, SESSION_SYNC_AUDIENCE);
}

function originOf(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * The credential the native sync client sends to `POST /v1/auth/exchange`: the app's own
 * `session-sync:grants.exchange` token for the contract's Session Sync origin. A preview relay
 * that is not that exact origin gets a typed refusal rather than a token for a service the build
 * is not registered with.
 */
export async function mobileSessionSyncCredential(epoch: number): Promise<string> {
  const origin = sessionSyncResourceOrigin();
  if (origin === null || SESSION_SYNC_URL === undefined || originOf(SESSION_SYNC_URL) !== origin) {
    throw new MobileUtsError('resource_not_available');
  }
  const credential = await mobileAccessToken(SESSION_SYNC_SCOPE, origin, epoch);
  return credential;
}
