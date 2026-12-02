import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { performRefresh, REFRESH_MARGIN_MS } from '@/lib/auth/credentials';
import {
  getActiveToken,
  getAuthTokenForRequest,
  isSignOutTeardownActive,
} from '@/lib/auth/token-owner';
import { MOBILE_USES_UTS } from '@/lib/auth/token-issuer';
import { mobileSessionSyncCredential } from '@/lib/auth/uts-session-sync';

/** A connection may renew credentials only for the account that opened it. */
export async function nativeRemoteCredential(epoch: number): Promise<string> {
  const assertOwner = () => {
    if (!isCurrentAuthEpoch(epoch) || isSignOutTeardownActive()) {
      throw new Error('Native remote account changed');
    }
  };
  assertOwner();
  if (MOBILE_USES_UTS) {
    const token = await mobileSessionSyncCredential(epoch);
    assertOwner();
    return token;
  }
  let token = await getAuthTokenForRequest();
  assertOwner();
  const active = getActiveToken();
  if (active?.expiresAtMs != null && active.expiresAtMs <= Date.now() + REFRESH_MARGIN_MS) {
    await performRefresh();
    assertOwner();
    token = await getAuthTokenForRequest();
    assertOwner();
  }
  if (!token) {
    throw new Error('Native remote requires sign-in');
  }
  return token;
}
