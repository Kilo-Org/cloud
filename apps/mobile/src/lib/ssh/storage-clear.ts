import { isProtectedDataAvailable, subscribeToProtectedDataAvailable } from '@/lib/protected-data';
import { pendingClearMarkerKey, SSH_STORAGE_CLEAR_KEY } from '@/lib/storage-keys';
import { captureTelemetry } from '@/lib/telemetry/error-sink';

const SSH_TABLES = [
  'ssh_forwards',
  'ssh_snippets',
  'ssh_known_hosts',
  'ssh_hosts',
  'ssh_keys',
] as const;

const MARKER_KEY = pendingClearMarkerKey(SSH_STORAGE_CLEAR_KEY);

function markerHelpers() {
  return import('@/lib/auth/secure-store-value');
}

const MARKER_WRITE_ATTEMPTS = 2;

let pendingClear = false;
let markerRetryRelease: (() => void) | undefined = undefined;
let storageClearGeneration = 0;
let storageOperation: Promise<void> = Promise.resolve();

/**
 * Serializes marker reconciliation and account-boundary wipes so one
 * operation's marker mutation cannot interleave with another's wipe.
 */
function serializeStorageOperation(task: () => Promise<void>): Promise<void> {
  const previous = storageOperation;
  const result = (async () => {
    await previous;
    await task();
  })();
  storageOperation = (async () => {
    try {
      await result;
    } catch {
      // Keep the queue draining; the caller receives the operation's rejection.
    }
  })();
  return result;
}

/** Marks the start of an account-boundary clear so in-flight handles fail closed. */
export function beginSshStorageClear(): void {
  storageClearGeneration += 1;
}

/** Whether a prior clear attempt left the SSH tables awaiting a retry. */
export function isSshStorageClearPending(): boolean {
  return pendingClear;
}

/** Current generation of account-boundary SSH storage clears. */
export function getSshStorageClearGeneration(): number {
  return storageClearGeneration;
}

function assertCurrent(check?: () => void): void {
  check?.();
}

function clearMarkerRetry(): void {
  const release = markerRetryRelease;
  markerRetryRelease = undefined;
  release?.();
}

function armMarkerRetry(): void {
  if (markerRetryRelease !== undefined) {
    return;
  }
  markerRetryRelease = subscribeToProtectedDataAvailable(() => {
    const release = markerRetryRelease;
    markerRetryRelease = undefined;
    release?.();
    void serializeStorageOperation(async () => {
      if (!pendingClear) {
        return;
      }
      await persistPendingClearMarkerBestEffort();
    });
  });
}

/**
 * Records the durable pending-clear marker, retrying a refused write once
 * while protected data is reachable.
 */
async function persistPendingClearMarker(): Promise<boolean> {
  for (let attempt = 0; attempt < MARKER_WRITE_ATTEMPTS; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop -- retry cadence: each attempt must settle before the next
      const { writePendingClearMarker } = await markerHelpers();
      // eslint-disable-next-line no-await-in-loop -- retry cadence: each attempt must settle before the next
      if (await writePendingClearMarker(MARKER_KEY)) {
        clearMarkerRetry();
        return true;
      }
    } catch {
      // A refused or unavailable write is retried below.
    }
    if (!isProtectedDataAvailable()) {
      break;
    }
  }
  return false;
}

/**
 * Persists the pending-clear marker and, when the write is still refused,
 * arms a retry for the next protected-data unlock so the marker becomes
 * durable. Until it lands, the in-memory pending flag keeps this runtime
 * from exposing the rows.
 */
async function persistPendingClearMarkerBestEffort(): Promise<void> {
  if (await persistPendingClearMarker()) {
    return;
  }
  armMarkerRetry();
}

async function wipeSshTables(check?: () => void): Promise<void> {
  assertCurrent(check);
  // Dynamic so importing this module (and the SSH store) does not load the
  // native SQLCipher module until a wipe or open actually needs it.
  const { encryptedDatabase } = await import('@/lib/persist/encrypted-kv');
  assertCurrent(check);
  const client = await encryptedDatabase();
  assertCurrent(check);
  client.withTransactionSync(() => {
    assertCurrent(check);
    for (const table of SSH_TABLES) {
      client.runSync(`delete from ${table}`);
    }
  });
  assertCurrent(check);
}

/**
 * Wipes the persisted SSH tables at an account boundary. Never rejects: a
 * failed wipe is reported, kept pending in memory, and recorded in the
 * lock-accessible marker so the next database open retries it before exposing
 * any rows.
 */
export function clearSshStorageBestEffort(): Promise<void> {
  return serializeStorageOperation(async () => {
    pendingClear = true;
    try {
      await wipeSshTables();
    } catch (error) {
      pendingClear = true;
      captureTelemetry({
        error,
        level: 'warning',
        tags: { 'error.subsystem': 'ssh-storage', 'error.operation': 'clear' },
      });
      await persistPendingClearMarkerBestEffort();
      return;
    }
    pendingClear = false;
    clearMarkerRetry();
    try {
      const { deletePendingClearMarker } = await markerHelpers();
      await deletePendingClearMarker(MARKER_KEY);
    } catch {
      // A remaining marker only makes the next open retry the already-safe clear.
    }
  });
}

/**
 * Fails closed until any in-memory or durable pending SSH-table clear has been
 * completed and its marker removed. An unreadable marker rejects without
 * touching the current tables.
 */
export function reconcileSshStorageClear(check?: () => void): Promise<void> {
  return serializeStorageOperation(async () => {
    assertCurrent(check);
    const { deletePendingClearMarker, readPendingClearMarker } = await markerHelpers();
    assertCurrent(check);
    const marker = await readPendingClearMarker(MARKER_KEY);
    assertCurrent(check);
    if (marker.status === 'unreadable') {
      throw new Error('SSH storage clear marker could not be read');
    }
    const durablePending = marker.value !== null;
    if (!pendingClear && !durablePending) {
      return;
    }
    pendingClear = true;
    try {
      await wipeSshTables(check);
    } catch (error) {
      if (!durablePending) {
        await persistPendingClearMarkerBestEffort();
      }
      throw error;
    }
    if (durablePending) {
      const removed = await deletePendingClearMarker(MARKER_KEY);
      assertCurrent(check);
      if (!removed) {
        throw new Error('SSH storage pending-clear marker could not be removed');
      }
    }
    pendingClear = false;
    clearMarkerRetry();
  });
}
