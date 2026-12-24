import { encryptedDatabase } from '@/lib/persist/encrypted-kv';
import { isProtectedDataAvailable, ProtectedDataUnavailableError } from '@/lib/protected-data';
import { captureTelemetry } from '@/lib/telemetry/error-sink';

import { type SqlValue, type SshDatabase } from './database';
import { waitForSshClear } from './session/native-teardown';

// The transient engine signals encrypted-kv retries its own open on. A clear
// failure carrying one can recover on a later attempt. The check walks the
// cause chain because Drizzle and open wrappers keep the engine error there.
const TRANSIENT_CLEAR_SIGNALS = [
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'database is locked',
  'database table is locked',
  'SQLITE_FULL',
  'database or disk is full',
  'SQLITE_READONLY',
  'attempt to write a readonly database',
  'SQLITE_PERM',
  'access permission denied',
  'SQLITE_CANTOPEN',
  'unable to open database file',
];

// Clear failures the pending-open guard can surface as retryable. The error
// identity is the signal, the same way encrypted-kv remembers an unclosed
// handle: a clear that lost protected data, timed out, or hit a transient
// engine signal can recover on the next attempt.
const retryableClearFailures = new WeakSet<Error>();

function markRetryableClearFailure(error: Error): Error {
  retryableClearFailures.add(error);
  return error;
}

function clearTransactionTimeoutError(): Error {
  return markRetryableClearFailure(
    new Error('the encrypted database did not finish its transaction, so SSH data was not cleared')
  );
}

function openBlockedByClearError(retryable: boolean): Error {
  const error = new Error('SSH data could not be cleared, so the store did not open');
  if (retryable) {
    retryableClearFailures.add(error);
  }
  return error;
}

function carriesTransientSignal(error: unknown): boolean {
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 4; depth += 1) {
    const candidate = current;
    if (TRANSIENT_CLEAR_SIGNALS.some(signal => candidate.message.includes(signal))) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

function isRecoverableClearFailure(error: unknown): boolean {
  return (
    error instanceof ProtectedDataUnavailableError ||
    (error instanceof Error && retryableClearFailures.has(error)) ||
    carriesTransientSignal(error)
  );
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
  await waitForSshClear();
  if (isSshStoreClearPending()) {
    await clearSshStore();
    if (isSshStoreClearPending()) {
      throw openBlockedByClearError(sshStoreClearRetryable);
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
let sshStoreClearRetryable = false;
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
    throw clearTransactionTimeoutError();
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
  sshStoreClearRetryable = false;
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
    sshStoreClearRetryable = true;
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
    sshStoreClearRetryable = false;
  } catch (error) {
    sshStoreClearRetryable = isRecoverableClearFailure(error);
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
 * for unlock, so trying again is what recovers it. It also covers a pending
 * wipe that failed for a transient reason (a busy database or a transaction
 * that outlived the wait), because the next attempt retries the wipe.
 * `unavailable` is a build without SQLCipher or a database the app could not
 * reopen, which trying again cannot fix: the state says so and offers no Retry.
 */
export type SshStorageFailure = 'locked' | 'unavailable';

export function classifySshStorageFailure(error: unknown): SshStorageFailure {
  if (error instanceof ProtectedDataUnavailableError || !isProtectedDataAvailable()) {
    return 'locked';
  }
  if (error instanceof Error && retryableClearFailures.has(error)) {
    return 'locked';
  }
  return 'unavailable';
}
