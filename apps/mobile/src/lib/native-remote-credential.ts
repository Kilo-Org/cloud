import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutTeardownActive } from '@/lib/auth/token-owner';
import { mobileSessionSyncCredential } from '@/lib/auth/uts-session-sync';

/** A connection may renew credentials only for the account that opened it. */
export async function nativeRemoteCredential(epoch: number, baseUrl?: string): Promise<string> {
  const assertOwner = () => {
    if (!isCurrentAuthEpoch(epoch) || isSignOutTeardownActive()) {
      throw new Error('Native remote account changed');
    }
  };
  assertOwner();
  const token = await mobileSessionSyncCredential(epoch, baseUrl);
  assertOwner();
  return token;
}
