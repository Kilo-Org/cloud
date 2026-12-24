import { encryptedDatabase } from '@/lib/persist/encrypted-kv';
import { isProtectedDataAvailable, ProtectedDataUnavailableError } from '@/lib/protected-data';

import { requireSshUserId, type SqlValue, type SshDatabase } from './database';
import { getActiveSshAccountUserId } from './session/owner';

/** The five SSH tables, in child-before-parent order for deletes. */
const SSH_TABLES = [
  'ssh_forwards',
  'ssh_snippets',
  'ssh_known_hosts',
  'ssh_hosts',
  'ssh_keys',
] as const;

/**
 * The device's encrypted database, in the shape the ssh stores query it with.
 *
 * Every read and write is scoped to the authenticated account. A caller that
 * knows which account owns the operation (a live session) passes that id so a
 * changed account fails closed instead of reading the new account's rows.
 *
 * Every screen reads and writes it on the JS thread through the synchronous
 * statements the stores use, so a query returns its rows rather than a promise
 * of them; only the open is asynchronous, and it is shared with the rest of the
 * app (`encryptedDatabase`).
 */
export async function sshDatabase(ownerUserId?: string | null): Promise<SshDatabase> {
  const activeUserId = getActiveSshAccountUserId();
  const userId = requireSshUserId(ownerUserId === undefined ? activeUserId : ownerUserId);
  if (activeUserId === null || activeUserId !== userId) {
    throw new Error('ssh storage: no active account matches this session');
  }
  const client = await encryptedDatabase();
  return {
    userId,
    getAllSync: <T>(source: string, params: SqlValue[]): T[] =>
      client.getAllSync<T>(source, params),
    runSync: (source: string, params: SqlValue[]) => {
      client.runSync(source, params);
    },
    withTransactionSync: (task: () => void) => {
      client.withTransactionSync(task);
    },
  };
}

async function clearSshRowsWhere(where: string, params: SqlValue[]): Promise<void> {
  const client = await encryptedDatabase();
  client.withTransactionSync(() => {
    for (const table of SSH_TABLES) {
      client.runSync(`delete from ${table} where ${where}`, params);
    }
  });
}

/**
 * Removes the departing account's SSH rows and every legacy unscoped row.
 * Without a known account id every SSH row on the device is removed, failing
 * closed rather than leaving another account's credentials behind.
 */
export async function clearSshStoredData(userId: string | null | undefined): Promise<void> {
  const normalized = userId?.trim() ?? '';
  if (normalized.length === 0) {
    await clearSshRowsWhere('1 = 1', []);
    return;
  }
  await clearSshRowsWhere('user_id = ? or user_id = ?', [normalized, '']);
}

/** Removes pre-upgrade rows that have no account yet (user_id = ''). */
export async function clearLegacySshData(): Promise<void> {
  await clearSshRowsWhere('user_id = ?', ['']);
}

/**
 * Assigns pre-upgrade unscoped rows to the restored account once, so an
 * upgrading signed-in user keeps their keys, hosts and forwards.
 */
export async function claimLegacySshData(userId: string): Promise<void> {
  const owner = requireSshUserId(userId);
  const client = await encryptedDatabase();
  client.withTransactionSync(() => {
    for (const table of SSH_TABLES) {
      client.runSync(`update ${table} set user_id = ? where user_id = ?`, [owner, '']);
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
