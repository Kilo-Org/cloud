import { encryptedDatabase } from '@/lib/persist/encrypted-kv';
import { isProtectedDataAvailable, ProtectedDataUnavailableError } from '@/lib/protected-data';
import { captureTelemetry } from '@/lib/telemetry/error-sink';

import { type SqlValue, type SshDatabase } from './database';
import { waitForSshClear } from './session/native-teardown';

/**
 * The device's encrypted database, in the shape the ssh stores query it with.
 *
 * Every screen reads and writes it on the JS thread through the synchronous
 * statements the stores use, so a query returns its rows rather than a promise
 * of them; only the open is asynchronous, and it is shared with the rest of the
 * app (`encryptedDatabase`).
 */
export async function sshDatabase(): Promise<SshDatabase> {
  await waitForSshClear();
  if (isSshStoreClearPending()) {
    await clearSshStore();
    if (isSshStoreClearPending()) {
      throw new Error('SSH data could not be cleared, so the store did not open');
    }
  }
  const client = await encryptedDatabase();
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

/** How long the SSH wipe lets another table's transaction finish. */
const CLEAR_TRANSACTION_WAIT_MS = 5_000;

/** Set while an account boundary asked for a wipe that has not completed yet. */
let sshStoreClearPending = false;
let inFlightStoreClear: Promise<void> | null = null;

function isSshStoreClearPending(): boolean {
  return sshStoreClearPending;
}

/** One loop turn, which lets an interrupted SQLCipher transaction reach its end. */
function nextTurn(): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, 0);
  });
}

async function waitForTransactionToClose(
  client: Awaited<ReturnType<typeof encryptedDatabase>>
): Promise<void> {
  const until = Date.now() + CLEAR_TRANSACTION_WAIT_MS;
  while (client.isInTransactionSync() && Date.now() < until) {
    // eslint-disable-next-line no-await-in-loop -- each turn lets the transaction that holds the connection run on
    await nextTurn();
  }
  if (client.isInTransactionSync()) {
    throw new Error(
      'the encrypted database did not finish its transaction, so SSH data was not cleared'
    );
  }
}

/**
 * Removes every persisted SSH credential and record at an account boundary.
 *
 * This opens the shared encrypted database directly instead of using
 * {@link sshDatabase}: teardown runs on the SSH clear barrier, and waiting for
 * that barrier before opening would deadlock the clear. The five tables are
 * deleted in one transaction, children before parents so foreign keys stay
 * enforced. When protected data is unavailable the clear returns without
 * waiting for unlock; the next signed-out launch or sign-in repeats it. A
 * failed or skipped wipe leaves the pending marker set, so the next store open
 * retries the wipe and refuses to serve rows if it still cannot complete.
 */
export async function clearSshStore(): Promise<void> {
  if (inFlightStoreClear !== null) {
    await inFlightStoreClear;
    return;
  }
  sshStoreClearPending = true;
  const clear = runStoreClear();
  inFlightStoreClear = clear;
  try {
    await clear;
  } finally {
    if (inFlightStoreClear === clear) {
      inFlightStoreClear = null;
    }
  }
}

async function runStoreClear(): Promise<void> {
  if (!isProtectedDataAvailable()) {
    return;
  }
  try {
    const client = await encryptedDatabase();
    await waitForTransactionToClose(client);
    client.withTransactionSync(() => {
      client.runSync('delete from ssh_forwards', []);
      client.runSync('delete from ssh_snippets', []);
      client.runSync('delete from ssh_known_hosts', []);
      client.runSync('delete from ssh_hosts', []);
      client.runSync('delete from ssh_keys', []);
    });
    sshStoreClearPending = false;
  } catch (error) {
    captureTelemetry({
      error,
      level: 'warning',
      tags: { 'error.subsystem': 'ssh', 'error.operation': 'clear-store' },
    });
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
