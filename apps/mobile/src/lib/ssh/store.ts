import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { encryptedDatabase } from '@/lib/persist/encrypted-kv';
import { isProtectedDataAvailable, ProtectedDataUnavailableError } from '@/lib/protected-data';

import {
  clearSshTables,
  isSshStoreClearComplete,
  isSshStoreClearPending,
  markSshStoreClearComplete,
  pendingSshStoreClearGeneration,
  type SqlValue,
  type SshDatabase,
} from './database';
import { waitForSshClear } from './session/native-teardown';

export { markSshStoreClearPending } from './database';

type EncryptedClient = Awaited<ReturnType<typeof encryptedDatabase>>;

function toSshDatabase(client: EncryptedClient): SshDatabase {
  return {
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
 * The device's encrypted database, in the shape the ssh stores query it with.
 *
 * Every screen reads and writes it on the JS thread through the synchronous
 * statements the stores use, so a query returns its rows rather than a promise
 * of them; only the open is asynchronous, and it is shared with the rest of the
 * app (`encryptedDatabase`).
 *
 * An account boundary fences callers by auth epoch: a caller whose epoch
 * changed while waiting for teardown or for the open is rejected, so a stale
 * pre-boundary write cannot repopulate a cleared table. Any pending persisted
 * wipe is flushed before the handle is handed out, and a failed flush rejects
 * the open instead of exposing uncleared rows.
 */
export async function sshDatabase(): Promise<SshDatabase> {
  const epoch = currentAuthEpoch();
  await waitForSshClear();
  if (!isCurrentAuthEpoch(epoch)) {
    throw new Error('SSH database access was superseded by an account change');
  }
  const client = await encryptedDatabase();
  if (!isCurrentAuthEpoch(epoch)) {
    throw new Error('SSH database access was superseded by an account change');
  }
  const db = toSshDatabase(client);
  if (isSshStoreClearPending()) {
    const generation = pendingSshStoreClearGeneration();
    clearSshTables(db);
    markSshStoreClearComplete(generation);
  }
  return db;
}

/**
 * Wipes every persisted SSH row for a boundary's clear generation.
 *
 * Leaves the wipe pending when protected data is unavailable or the open or
 * delete fails, so the next database open finishes it before exposing rows.
 * A generation that has already completed is a no-op.
 */
export async function clearPersistedSshStore(generation: number): Promise<void> {
  if (isSshStoreClearComplete(generation)) {
    return;
  }
  if (!isProtectedDataAvailable()) {
    throw new ProtectedDataUnavailableError();
  }
  const client = await encryptedDatabase();
  if (isSshStoreClearComplete(generation)) {
    return;
  }
  const through = Math.max(generation, pendingSshStoreClearGeneration());
  clearSshTables(toSshDatabase(client));
  markSshStoreClearComplete(through);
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
