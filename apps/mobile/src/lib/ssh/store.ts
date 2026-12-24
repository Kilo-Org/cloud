import { encryptedDatabase } from '@/lib/persist/encrypted-kv';
import { isProtectedDataAvailable, ProtectedDataUnavailableError } from '@/lib/protected-data';

import { type SqlValue, type SshDatabase } from './database';
import { getActiveSshAccountUserId } from './session/owner';

/** Every SSH table, in the order foreign keys let rows be deleted safely. */
const SSH_TABLES_IN_DELETE_ORDER = [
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
 *
 * The connection carries the active account id so every store statement is
 * scoped to it. Signed out there is no active account, so the store fails
 * closed instead of opening unscoped rows.
 */
export async function sshDatabase(): Promise<SshDatabase> {
  const accountId = getActiveSshAccountUserId();
  if (accountId === null) {
    throw new Error('ssh: no active account');
  }
  const client = await encryptedDatabase();
  if (getActiveSshAccountUserId() !== accountId) {
    throw new Error('ssh: active account changed');
  }
  return {
    accountId,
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
 * Assigns pre-scoping rows (written before the account columns existed) to the
 * restored account once. Only a restored signed-in session calls this, so rows
 * left on a signed-out device are never claimed by a fresh sign-in.
 */
export async function claimLegacySshDataForAccount(accountId: string): Promise<void> {
  const normalized = accountId.trim();
  if (normalized.length === 0) {
    throw new Error('ssh: account id is required');
  }
  const client = await encryptedDatabase();
  client.withTransactionSync(() => {
    for (const table of SSH_TABLES_IN_DELETE_ORDER) {
      client.runSync(`update ${table} set account_id = ? where account_id is null`, normalized);
    }
  });
}

/**
 * Deletes stored SSH rows at an account boundary.
 *
 * A known departing account loses its own rows and any legacy unscoped rows;
 * an unknown departing account (or a confirmed signed-out launch) loses every
 * row. Native teardown runs before this so no live session writes a row back.
 */
export async function clearSshAccountData(accountId: string | null | undefined): Promise<void> {
  const normalized = (accountId ?? '').trim();
  const client = await encryptedDatabase();
  client.withTransactionSync(() => {
    for (const table of SSH_TABLES_IN_DELETE_ORDER) {
      if (normalized.length > 0) {
        client.runSync(
          `delete from ${table} where account_id = ? or account_id is null`,
          normalized
        );
      } else {
        client.runSync(`delete from ${table}`);
      }
    }
  });
}

/**
 * Deletes every stored SSH row only while no account is active.
 *
 * The signed-out launch runs this best-effort after native teardown settles. A
 * sign-in that lands while that task waits must not lose rows under its
 * account, so the check runs both before opening the database and inside the
 * delete transaction.
 */
export async function clearSshAccountDataIfSignedOut(): Promise<void> {
  if (getActiveSshAccountUserId() !== null) {
    return;
  }
  const client = await encryptedDatabase();
  client.withTransactionSync(() => {
    if (getActiveSshAccountUserId() !== null) {
      return;
    }
    for (const table of SSH_TABLES_IN_DELETE_ORDER) {
      client.runSync(`delete from ${table}`);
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
