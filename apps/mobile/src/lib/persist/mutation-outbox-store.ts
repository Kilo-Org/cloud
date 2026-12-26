import {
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

export type { MutationOutboxSnapshot, OutboxRowInput };
export { EMPTY_MUTATION_OUTBOX_SNAPSHOT_LOADED, EMPTY_MUTATION_OUTBOX_SNAPSHOT_UNLOADED };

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
  const state = getOrCreateOutboxState(userId);
  if (state.snapshot.loaded) {
    return Promise.resolve('loaded');
  }
  return startOutboxLoad(state, false);
}

export function refreshMutationOutbox(userId: string | undefined): void {
  if (!userId) {
    return;
  }
  const state = getOrCreateOutboxState(userId);
  void startOutboxLoad(state, true);
}

export async function whenMutationOutboxLoaded(userId: string | undefined): Promise<boolean> {
  if (!userId) {
    return true;
  }
  const state = getOrCreateOutboxState(userId);
  if (!isOutboxStateActive(state)) {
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

function findStoredOperationKey(
  state: UserOutboxState | undefined,
  fingerprint: string,
  taxonomy: 'safe-retry' | 'reconcile-first'
): string | undefined {
  return state?.snapshot.rows.find(
    candidate => candidate.fingerprint === fingerprint && candidate.taxonomy === taxonomy
  )?.operationKey;
}

export function writeMutationOutboxSafeRetry(
  userId: string | undefined,
  row: OutboxRowInput
): Promise<void> {
  if (!userId) {
    return Promise.resolve();
  }
  const version = getOutboxStoreVersion();
  return enqueueOutboxMutation(userId, row.fingerprint, async () => {
    if (!isOutboxStoreVersion(version)) {
      return;
    }
    const state = getOutboxState(userId);
    // A stored safe-retry row owns its operationKey: a relaunch must reuse
    // it, so a fresh in-memory key must never overwrite the stored one.
    const operationKey =
      findStoredOperationKey(state, row.fingerprint, 'safe-retry') ?? row.operationKey;
    const nextRow: OutboxRow = { ...row, operationKey, taxonomy: 'safe-retry' };
    await writePersistedOutboxRow(userId, nextRow);
    if (state !== undefined && isOutboxStoreVersion(version) && isOutboxStateActive(state)) {
      upsertOutboxStateRow(state, nextRow);
    }
  });
}

export function writeMutationOutboxReconcileFirst(
  userId: string | undefined,
  row: OutboxRowInput & { scope: string }
): Promise<string> {
  if (!userId) {
    return Promise.resolve(row.operationKey);
  }
  const version = getOutboxStoreVersion();
  return enqueueOutboxMutation(userId, row.fingerprint, async () => {
    if (!isOutboxStoreVersion(version)) {
      return row.operationKey;
    }
    const state = getOutboxState(userId);
    // A stored reconcile-first row owns its operationKey: a "Sync now" that
    // races a crash row must not replace the stored key with a fresh
    // in-memory key, or the reconcile retry would POST the wrong key. The
    // resolved key is returned so the caller POSTs the row's own key.
    const operationKey =
      findStoredOperationKey(state, row.fingerprint, 'reconcile-first') ?? row.operationKey;
    const nextRow: OutboxRow = { ...row, operationKey, taxonomy: 'reconcile-first' };
    await writePersistedOutboxRow(userId, nextRow);
    if (state !== undefined && isOutboxStoreVersion(version) && isOutboxStateActive(state)) {
      upsertOutboxStateRow(state, nextRow);
    }
    return operationKey;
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
    const state = getOutboxState(userId);
    const removed = await removePersistedOutboxRow(userId, fingerprint);
    // Only a committed delete may drop the row: a row that is still stored
    // must stay visible, or its reconcile card vanishes while a relaunch
    // reads the row back.
    if (!removed) {
      return false;
    }
    if (state !== undefined && isOutboxStoreVersion(version) && isOutboxStateActive(state)) {
      recordOutboxInFlightMutation(state, fingerprint, { kind: 'remove' });
      const rows = state.snapshot.rows.filter(candidate => candidate.fingerprint !== fingerprint);
      if (rows.length !== state.snapshot.rows.length) {
        publishOutboxSnapshot(state, { ...state.snapshot, rows });
      }
    }
    return true;
  });
}

/** Test-only: drop every per-user snapshot and fence pending async work. */
export function __resetMutationOutboxStoreForTests(): void {
  resetOutboxStoreState();
}
