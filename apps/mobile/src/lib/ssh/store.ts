import {
  readStoredValueForUpdate,
  writeStoredValue,
  writeStoredValueSafe,
} from '@/lib/auth/secure-store-value';
import { encryptedDatabase } from '@/lib/persist/encrypted-kv';
import { isProtectedDataAvailable, ProtectedDataUnavailableError } from '@/lib/protected-data';
import { ACTIVE_USER_ID_KEY, SSH_LEGACY_ROWS_STATE_KEY } from '@/lib/storage-keys';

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

const LEGACY_ROWS_CLEARED = JSON.stringify({ state: 'cleared' });
const legacyRowsAdoptedBy = (userId: string): string =>
  JSON.stringify({ state: 'adopted', userId });

/**
 * Records that unscoped rows must not be adopted any more. Runs before the
 * rows are removed so a delete that rejects or is interrupted cannot leave
 * them available to whichever account restores next.
 */
async function markLegacyRowsCleared(): Promise<Error | null> {
  try {
    await writeStoredValue(SSH_LEGACY_ROWS_STATE_KEY, LEGACY_ROWS_CLEARED);
    return null;
  } catch (error) {
    return error instanceof Error
      ? error
      : new Error('ssh: could not record the legacy rows disposition', { cause: error });
  }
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
  const initialUserId = getActiveSshAccountUserId();
  if (initialUserId === null) {
    throw new Error('ssh: no signed-in account');
  }
  const client = await encryptedDatabase();
  const currentUserId = getActiveSshAccountUserId();
  if (currentUserId === null) {
    throw new Error('ssh: no signed-in account');
  }
  if (currentUserId !== initialUserId) {
    throw new Error('ssh: the signed-in account changed while opening the database');
  }
  return {
    userId: initialUserId,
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
 * an account. Runs when a signed-in session is restored, before screens query,
 * and only adopts them while the stored identity names that same account and
 * no earlier boundary has recorded a decision for the rows.
 */
export async function claimLegacySshRows(userId: string): Promise<void> {
  const owner = requireAccountId(userId);
  // Only the active account may adopt rows, and only while the stored
  // identity hint and the recorded disposition both show this is the first
  // signed-in launch of this build for that account.
  if (getActiveSshAccountUserId() !== owner) {
    return;
  }
  const initialDecision = await readStoredValueForUpdate(SSH_LEGACY_ROWS_STATE_KEY);
  if (initialDecision.status !== 'value' || initialDecision.value !== null) {
    return;
  }
  const initialHint = await readStoredValueForUpdate(ACTIVE_USER_ID_KEY);
  if (initialHint.status !== 'value' || initialHint.value !== owner) {
    return;
  }
  const client = await encryptedDatabase();
  if (getActiveSshAccountUserId() !== owner) {
    return;
  }
  // Re-check after the open, before the synchronous transaction, so a boundary
  // that recorded its decision while the database was opening still wins.
  const currentDecision = await readStoredValueForUpdate(SSH_LEGACY_ROWS_STATE_KEY);
  if (currentDecision.status !== 'value' || currentDecision.value !== null) {
    return;
  }
  const currentHint = await readStoredValueForUpdate(ACTIVE_USER_ID_KEY);
  if (currentHint.status !== 'value' || currentHint.value !== owner) {
    return;
  }
  if (getActiveSshAccountUserId() !== owner) {
    return;
  }
  client.withTransactionSync(() => {
    for (const table of SSH_TABLES) {
      client.runSync(`update ${table} set user_id = ? where user_id = ''`, owner);
    }
  });
  await writeStoredValueSafe(SSH_LEGACY_ROWS_STATE_KEY, legacyRowsAdoptedBy(owner));
}

/**
 * Drops any rows left behind without an owning account. Signed-out launches
 * and account switches call this so legacy rows can never reach a later user.
 * The disposition is stored before the delete so an interrupted delete still
 * leaves them unavailable to the next restoring account.
 */
export async function purgeLegacySshRows(): Promise<void> {
  const markerError = await markLegacyRowsCleared();
  try {
    const client = await encryptedDatabase();
    client.withTransactionSync(() => {
      for (const table of SSH_TABLES) {
        client.runSync(`delete from ${table} where user_id = ''`);
      }
    });
  } catch (error) {
    throw markerError ?? error;
  }
}

/**
 * Removes the departing account's SSH rows and any unscoped legacy rows in one
 * transaction. A sign-out that cannot name the account removes every SSH row.
 */
export async function clearSshRowsForSignOut(userId: string | null): Promise<void> {
  const owner = userId === null ? '' : userId.trim();
  const markerError = await markLegacyRowsCleared();
  try {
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
  } catch (error) {
    throw markerError ?? error;
  }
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
