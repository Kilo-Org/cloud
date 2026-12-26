import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  listOutboxRows,
  type OutboxRow,
  removeOutboxRow as removePersistedOutboxRow,
  writeOutboxRow as writePersistedOutboxRow,
} from '@/lib/persist/mutation-outbox';
import {
  disposeOutboxState,
  EMPTY_MUTATION_OUTBOX_SNAPSHOT_LOADED,
  EMPTY_MUTATION_OUTBOX_SNAPSHOT_UNLOADED,
  enqueueOutboxMutation,
  getOrCreateOutboxState,
  getOutboxState,
  getOutboxStoreVersion,
  isOutboxStateActive,
  isOutboxStoreVersion,
  type LoadOutcome,
  type MutationOutboxSnapshot,
  type OutboxRowInput,
  publishOutboxSnapshot,
  recordOutboxInFlightMutation,
  resetOutboxStoreState,
  startOutboxLoad,
  upsertOutboxStateRow,
  type UserOutboxState,
} from '@/lib/persist/mutation-outbox-state';

export type { OutboxRowInput };
export { EMPTY_MUTATION_OUTBOX_SNAPSHOT_LOADED, EMPTY_MUTATION_OUTBOX_SNAPSHOT_UNLOADED };

/**
 * Outcome of a write helper: `stale` means auth/store fencing skipped it, so
 * callers abort silently; `unreadable` means the durable key read failed while
 * the account was still valid, so the caller must report a readable failure.
 */
export type OutboxWriteResult =
  | { ok: true; operationKey: string }
  | { ok: false; reason: 'stale' | 'unreadable' };

const STALE_WRITE: OutboxWriteResult = { ok: false, reason: 'stale' };
const UNREADABLE_WRITE: OutboxWriteResult = { ok: false, reason: 'unreadable' };

export function subscribeMutationOutbox(
  userId: string | undefined,
  listener: () => void
): () => void {
  if (!userId) {
    return () => undefined;
  }
  const state = getOrCreateOutboxState(userId);
  state.listeners.add(listener);
  let subscribed = true;
  return () => {
    if (!subscribed) {
      return;
    }
    subscribed = false;
    state.listeners.delete(listener);
    if (state.listeners.size === 0) {
      disposeOutboxState(state);
    }
  };
}

export function getMutationOutboxSnapshot(userId: string | undefined): MutationOutboxSnapshot {
  if (!userId) {
    return EMPTY_MUTATION_OUTBOX_SNAPSHOT_LOADED;
  }
  return getOutboxState(userId)?.snapshot ?? EMPTY_MUTATION_OUTBOX_SNAPSHOT_UNLOADED;
}

export function ensureMutationOutboxLoaded(userId: string | undefined): Promise<LoadOutcome> {
  if (!userId) {
    return Promise.resolve('loaded');
  }
  const state = getOutboxState(userId);
  if (state === undefined || !isOutboxStateActive(state)) {
    return Promise.resolve('superseded');
  }
  // A failed launch read is not a settled empty outbox: retry for a newly
  // mounted consumer (deduped by the in-flight request) so it can recover.
  if (state.snapshot.loaded && !state.snapshot.loadFailed) {
    return Promise.resolve('loaded');
  }
  return startOutboxLoad(state, false);
}

export function refreshMutationOutbox(userId: string | undefined): void {
  if (!userId) {
    return;
  }
  // Never create a state for a refresh: a retained callback after unmount or
  // identity change would otherwise mint an undisposable snapshot holding the
  // user's outbox payloads.
  const state = getOutboxState(userId);
  if (state === undefined || !isOutboxStateActive(state)) {
    return;
  }
  void startOutboxLoad(state, true);
}

export async function whenMutationOutboxLoaded(userId: string | undefined): Promise<boolean> {
  if (!userId) {
    return true;
  }
  const state = getOutboxState(userId);
  if (state === undefined || !isOutboxStateActive(state)) {
    return false;
  }
  if (!state.snapshot.loaded) {
    void startOutboxLoad(state, false);
    await new Promise<void>(resolve => {
      if (!isOutboxStateActive(state) || state.snapshot.loaded) {
        resolve();
        return;
      }
      state.waiters.add(resolve);
    });
  }
  if (!isOutboxStateActive(state)) {
    return false;
  }
  // A failed read must never pass as "no stored rows"; re-read so the user's
  // retry can succeed, and report the failure so the caller refuses.
  if (state.snapshot.loadFailed) {
    const outcome = await startOutboxLoad(state, false);
    return outcome === 'loaded' && isOutboxStateActive(state);
  }
  return true;
}

export function getStoredMutationOutboxKey(
  userId: string | undefined,
  fingerprint: string
): string | null {
  if (!userId) {
    return null;
  }
  const state = getOutboxState(userId);
  if (state === undefined) {
    return null;
  }
  const row = state.snapshot.rows.find(
    candidate => candidate.fingerprint === fingerprint && candidate.taxonomy === 'safe-retry'
  );
  return row?.operationKey ?? null;
}

function findStoredRowKey(
  rows: readonly OutboxRow[] | undefined,
  fingerprint: string,
  taxonomy: 'safe-retry' | 'reconcile-first'
): string | undefined {
  return rows?.find(
    candidate => candidate.fingerprint === fingerprint && candidate.taxonomy === taxonomy
  )?.operationKey;
}

function findStoredOperationKey(
  state: UserOutboxState | undefined,
  fingerprint: string,
  taxonomy: 'safe-retry' | 'reconcile-first'
): string | undefined {
  return findStoredRowKey(state?.snapshot.rows, fingerprint, taxonomy);
}

/**
 * Resolves the operationKey a write must carry before it persists the row. A
 * loaded in-memory snapshot is authoritative; otherwise (no active state, or
 * the snapshot has not loaded cleanly) the durable outbox is read so a fresh
 * key can never overwrite a row the snapshot cannot see. When the durable read
 * fails, `canPersist` is false: the write is skipped rather than risk replacing
 * a stored key with a fresh one.
 */
type WriteKeyResolution = {
  userId: string;
  fingerprint: string;
  taxonomy: 'safe-retry' | 'reconcile-first';
  fallback: string;
};

async function resolveWriteOperationKey({
  userId,
  fingerprint,
  taxonomy,
  fallback,
}: WriteKeyResolution): Promise<{ operationKey: string; canPersist: boolean }> {
  const state = getOutboxState(userId);
  if (
    state !== undefined &&
    isOutboxStateActive(state) &&
    state.snapshot.loaded &&
    !state.snapshot.loadFailed
  ) {
    return {
      operationKey: findStoredOperationKey(state, fingerprint, taxonomy) ?? fallback,
      canPersist: true,
    };
  }
  const rows = await listOutboxRows(userId);
  if (rows === null) {
    return { operationKey: fallback, canPersist: false };
  }
  return {
    operationKey: findStoredRowKey(rows, fingerprint, taxonomy) ?? fallback,
    canPersist: true,
  };
}

function publishUpsertedRow(userId: string, row: OutboxRow): void {
  const state = getOutboxState(userId);
  if (state !== undefined && isOutboxStateActive(state)) {
    upsertOutboxStateRow(state, row);
  }
}

export function writeMutationOutboxSafeRetry(
  userId: string | undefined,
  row: OutboxRowInput
): Promise<OutboxWriteResult> {
  if (!userId) {
    return Promise.resolve({ ok: true, operationKey: row.operationKey });
  }
  const version = getOutboxStoreVersion();
  const authEpoch = currentAuthEpoch();
  return enqueueOutboxMutation(userId, row.fingerprint, async () => {
    if (!isOutboxStoreVersion(version) || !isCurrentAuthEpoch(authEpoch)) {
      return STALE_WRITE;
    }
    // A stored safe-retry row owns its operationKey: a relaunch must reuse
    // it, so a fresh in-memory key must never overwrite the stored one.
    const { operationKey, canPersist } = await resolveWriteOperationKey({
      userId,
      fingerprint: row.fingerprint,
      taxonomy: 'safe-retry',
      fallback: row.operationKey,
    });
    if (!isOutboxStoreVersion(version) || !isCurrentAuthEpoch(authEpoch)) {
      return STALE_WRITE;
    }
    if (!canPersist) {
      return UNREADABLE_WRITE;
    }
    const nextRow: OutboxRow = { ...row, operationKey, taxonomy: 'safe-retry' };
    await writePersistedOutboxRow(userId, nextRow);
    if (!isOutboxStoreVersion(version) || !isCurrentAuthEpoch(authEpoch)) {
      return STALE_WRITE;
    }
    // Re-resolve the active state after the durable write: the state captured
    // before the await may have been disposed while a replacement snapshot
    // mounted and started its own load. Publish into the replacement so its
    // snapshot cannot stay stale and miss this committed row.
    publishUpsertedRow(userId, nextRow);
    return { ok: true, operationKey };
  });
}

export function writeMutationOutboxReconcileFirst(
  userId: string | undefined,
  row: OutboxRowInput & { scope: string }
): Promise<OutboxWriteResult> {
  if (!userId) {
    return Promise.resolve({ ok: true, operationKey: row.operationKey });
  }
  const version = getOutboxStoreVersion();
  const authEpoch = currentAuthEpoch();
  return enqueueOutboxMutation(userId, row.fingerprint, async () => {
    if (!isOutboxStoreVersion(version) || !isCurrentAuthEpoch(authEpoch)) {
      return STALE_WRITE;
    }
    // A stored reconcile-first row owns its operationKey: a "Sync now" that
    // races a crash row must not replace the stored key with a fresh
    // in-memory key, or the reconcile retry would POST the wrong key. The
    // resolved key is returned so the caller POSTs the row's own key.
    const { operationKey, canPersist } = await resolveWriteOperationKey({
      userId,
      fingerprint: row.fingerprint,
      taxonomy: 'reconcile-first',
      fallback: row.operationKey,
    });
    if (!isOutboxStoreVersion(version) || !isCurrentAuthEpoch(authEpoch)) {
      return STALE_WRITE;
    }
    if (!canPersist) {
      return UNREADABLE_WRITE;
    }
    const nextRow: OutboxRow = { ...row, operationKey, taxonomy: 'reconcile-first' };
    await writePersistedOutboxRow(userId, nextRow);
    if (!isOutboxStoreVersion(version) || !isCurrentAuthEpoch(authEpoch)) {
      return STALE_WRITE;
    }
    publishUpsertedRow(userId, nextRow);
    return { ok: true, operationKey };
  });
}

export function removeMutationOutboxRow(
  userId: string | undefined,
  fingerprint: string
): Promise<boolean> {
  if (!userId) {
    return Promise.resolve(true);
  }
  const version = getOutboxStoreVersion();
  return enqueueOutboxMutation(userId, fingerprint, async () => {
    if (!isOutboxStoreVersion(version)) {
      return false;
    }
    const removed = await removePersistedOutboxRow(userId, fingerprint);
    // Only a committed delete may drop the row: a row that is still stored
    // must stay visible, or its reconcile card vanishes while a relaunch
    // reads the row back.
    if (!removed) {
      return false;
    }
    if (isOutboxStoreVersion(version)) {
      // Re-resolve the active state after the await so a replacement snapshot
      // mounted during the delete also drops the row (and blocks a stale list
      // read from resurrecting it).
      const state = getOutboxState(userId);
      if (state !== undefined && isOutboxStateActive(state)) {
        recordOutboxInFlightMutation(state, fingerprint, { kind: 'remove' });
        const rows = state.snapshot.rows.filter(candidate => candidate.fingerprint !== fingerprint);
        if (rows.length !== state.snapshot.rows.length) {
          publishOutboxSnapshot(state, { ...state.snapshot, rows });
        }
      }
    }
    return true;
  });
}

/** Test-only: drop every per-user snapshot and fence pending async work. */
export function __resetMutationOutboxStoreForTests(): void {
  resetOutboxStoreState();
}
