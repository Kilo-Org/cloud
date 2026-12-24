import { encryptedDatabase } from '@/lib/persist/encrypted-kv';
import { isProtectedDataAvailable, ProtectedDataUnavailableError } from '@/lib/protected-data';

import { type SqlValue, type SshDatabase } from './database';
import { getActiveSshAccountUserId } from './session/owner';

const SSH_TABLES = [
  'ssh_forwards',
  'ssh_snippets',
  'ssh_known_hosts',
  'ssh_hosts',
  'ssh_keys',
] as const;

function requireAccountId(userId: string): string {
  const owner = userId.trim();
  if (owner.length === 0) {
    throw new Error('ssh: an owner account id is required');
  }
  return owner;
}

/**
 * The device's encrypted database, in the shape the ssh stores query it with.
 *
 * Every screen reads and writes it on the JS thread through the synchronous
 * statements the stores use, so a query returns its rows rather than a promise
 * of them; only the open is asynchronous, and it is shared with the rest of the
 * app (`encryptedDatabase`).
 */
export async function sshDatabase(): Promise<SshDatabase> {
  if (getActiveSshAccountUserId() === null) {
    throw new Error('ssh: no signed-in account');
  }
  const client = await encryptedDatabase();
  const userId = getActiveSshAccountUserId();
  if (userId === null) {
    throw new Error('ssh: no signed-in account');
  }
  return {
    userId,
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
 * Claims the rows an earlier install stored before SSH tables were scoped to
 * an account. Runs when a signed-in session is restored, before screens query.
 */
export async function claimLegacySshRows(userId: string): Promise<void> {
  const owner = requireAccountId(userId);
  const client = await encryptedDatabase();
  client.withTransactionSync(() => {
    for (const table of SSH_TABLES) {
      client.runSync(`update ${table} set user_id = ? where user_id = ''`, owner);
    }
  });
}

/**
 * Drops any rows left behind without an owning account. Signed-out launches
 * and account switches call this so legacy rows can never reach a later user.
 */
export async function purgeLegacySshRows(): Promise<void> {
  const client = await encryptedDatabase();
  client.withTransactionSync(() => {
    for (const table of SSH_TABLES) {
      client.runSync(`delete from ${table} where user_id = ''`);
    }
  });
}

/**
 * Removes the departing account's SSH rows and any unscoped legacy rows in one
 * transaction. A sign-out that cannot name the account removes every SSH row.
 */
export async function clearSshRowsForSignOut(userId: string | null): Promise<void> {
  const owner = userId === null ? '' : userId.trim();
  const client = await encryptedDatabase();
  client.withTransactionSync(() => {
    for (const table of SSH_TABLES) {
      if (owner.length === 0) {
        client.runSync(`delete from ${table}`);
      } else {
        client.runSync(`delete from ${table} where user_id = ? or user_id = ''`, owner);
      }
    }
  });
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
