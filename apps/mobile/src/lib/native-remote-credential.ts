import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { mobileSessionSyncCredential } from '@/lib/auth/uts-session-sync';

/** A connection may renew credentials only for the account that opened it. */
export async function nativeRemoteCredential(epoch: number): Promise<string> {
  if (!isCurrentAuthEpoch(epoch)) {
    throw new Error('Native remote account changed');
  }
  const token = await mobileSessionSyncCredential(epoch);
  if (!isCurrentAuthEpoch(epoch)) {
    throw new Error('Native remote account changed');
  }
  return token;
}
