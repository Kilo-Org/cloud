import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { encryptedDatabase } from '@/lib/persist/encrypted-kv';
import { isProtectedDataAvailable, ProtectedDataUnavailableError } from '@/lib/protected-data';

import { type SqlValue, type SshDatabase } from './database';
import { getActiveSshAccountUserId } from './session/owner';

/** Raised when an SSH store handle is requested without an authenticated account. */
export class SshAccountRequiredError extends Error {
  override readonly name = 'SshAccountRequiredError';
}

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
 * Every screen reads and writes it on the JS thread through the synchronous
 * statements the stores use, so a query returns its rows rather than a promise
 * of them; only the open is asynchronous, and it is shared with the rest of the
 * app (`encryptedDatabase`).
 */
export async function sshDatabase(): Promise<SshDatabase> {
  const requestedUserId = getActiveSshAccountUserId();
  if (requestedUserId === null) {
    throw new SshAccountRequiredError('ssh store: no authenticated account is active');
  }
  const requestedEpoch = currentAuthEpoch();
  const client = await encryptedDatabase();
  const userId = getActiveSshAccountUserId();
  if (userId === null || userId !== requestedUserId || !isCurrentAuthEpoch(requestedEpoch)) {
    throw new SshAccountRequiredError(
      'ssh store: active account changed while opening the database'
    );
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
 * Removes the leaving account's SSH rows and any legacy unscoped rows in one
 * transaction. An unknown leaving account removes every SSH row.
 */
export async function clearSshRowsForAccount(userId: string | null): Promise<void> {
  const client = await encryptedDatabase();
  client.withTransactionSync(() => {
    for (const table of SSH_TABLES) {
      if (userId === null) {
        client.runSync(`delete from ${table}`);
      } else {
        client.runSync(`delete from ${table} where user_id = ? or user_id is null`, userId);
      }
    }
  });
}

/** Removes pre-upgrade rows that no account has claimed yet. */
export async function deleteLegacySshRows(): Promise<void> {
  const client = await encryptedDatabase();
  client.withTransactionSync(() => {
    for (const table of SSH_TABLES) {
      client.runSync(`delete from ${table} where user_id is null`);
    }
  });
}

/**
 * Removes unclaimed legacy rows and every row owned by another account in one
 * transaction, leaving `userId`'s own rows intact for sign-in.
 */
export async function clearSshRowsForOtherAccounts(userId: string): Promise<void> {
  const client = await encryptedDatabase();
  client.withTransactionSync(() => {
    for (const table of SSH_TABLES) {
      client.runSync(`delete from ${table} where user_id is null or user_id <> ?`, userId);
    }
  });
}

/** Claims pre-upgrade rows for the account restored on a cold start. */
export async function claimLegacySshRows(userId: string): Promise<void> {
  const client = await encryptedDatabase();
  client.withTransactionSync(() => {
    client.runSync(
      `delete from ssh_known_hosts
        where user_id is null and exists (
          select 1 from ssh_known_hosts existing
          where existing.user_id = ?
            and existing.host_pattern = ssh_known_hosts.host_pattern
            and existing.key_algorithm = ssh_known_hosts.key_algorithm
        )`,
      userId
    );
    client.runSync(
      `delete from ssh_forwards
        where user_id is null and exists (
          select 1 from ssh_forwards existing
          where existing.user_id = ?
            and existing.host_id = ssh_forwards.host_id
            and existing.direction = ssh_forwards.direction
            and existing.bind_host = ssh_forwards.bind_host
            and existing.bind_port = ssh_forwards.bind_port
        )`,
      userId
    );
    for (const table of SSH_TABLES) {
      client.runSync(`update ${table} set user_id = ? where user_id is null`, userId);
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
