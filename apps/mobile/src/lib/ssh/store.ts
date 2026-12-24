import { encryptedDatabase } from '@/lib/persist/encrypted-kv';
import { isProtectedDataAvailable, ProtectedDataUnavailableError } from '@/lib/protected-data';

import { type SqlValue, type SshDatabase } from './database';
import { getActiveSshAccountUserId } from './session/owner';

/**
 * The device's encrypted database, in the shape the ssh stores query it with,
 * bound to the active authenticated account.
 *
 * Every screen reads and writes it on the JS thread through the synchronous
 * statements the stores use, so a query returns its rows rather than a promise
 * of them; only the open is asynchronous, and it is shared with the rest of the
 * app (`encryptedDatabase`). With no authenticated account the open fails
 * closed so no SSH row can be read or written while signed out.
 */
export async function sshDatabase(
  userId: string | null | undefined = getActiveSshAccountUserId()
): Promise<SshDatabase> {
  const accountId = userId?.trim() ?? '';
  if (accountId.length === 0) {
    throw new Error('ssh: no authenticated account');
  }
  const client = await encryptedDatabase();
  return {
    userId: accountId,
    getAllSync: <T>(source: string, params: SqlValue[]): T[] =>
      client.getAllSync<T>(source, ...params),
    runSync: (source: string, params: SqlValue[]) => {
      client.runSync(source, ...params);
    },
    withTransactionSync: (task: () => void) => {
      client.withTransactionSync(task);
    },
  };
}

/**
 * Why the on-device store would not open.
 *
 * `locked` is the device's keychain refusing while it is locked: the open waits
 * for unlock, so trying again is what recovers it. `unavailable` is a build
 * without SQLCipher or a database the app could not reopen, which trying again
 * cannot fix: the state says so and offers no Retry.
 */
export type SshStorageFailure = 'locked' | 'unavailable';

export function classifySshStorageFailure(error: unknown): SshStorageFailure {
  if (error instanceof ProtectedDataUnavailableError || !isProtectedDataAvailable()) {
    return 'locked';
  }
  return 'unavailable';
}
