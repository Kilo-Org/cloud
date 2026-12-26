import { listOutboxRows, type OutboxRow } from '@/lib/persist/mutation-outbox';

/** A row the caller supplies; the taxonomy is forced by the write helper. */
export type OutboxRowInput = {
  operationKey: string;
  fingerprint: string;
  input: unknown;
};

export type MutationOutboxSnapshot = {
  rows: readonly OutboxRow[];
  loaded: boolean;
  loadFailed: boolean;
};

/** What one load did: applied its rows, failed to read them, or was superseded. */
export type LoadOutcome = 'loaded' | 'failed' | 'superseded';

type LoadRequest = {
  generation: number;
  promise: Promise<LoadOutcome>;
};

type MutationLogEntry =
  | { seq: number; kind: 'upsert'; row: OutboxRow }
  | { seq: number; kind: 'remove' };

export type UserOutboxState = {
  userId: string;
  snapshot: MutationOutboxSnapshot;
  listeners: Set<() => void>;
  waiters: Set<() => void>;
  generation: number;
  inFlight: LoadRequest | null;
  mutationSeq: number;
  mutations: Map<string, MutationLogEntry>;
  disposed: boolean;
};

const EMPTY_ROWS: readonly OutboxRow[] = [];

export const EMPTY_MUTATION_OUTBOX_SNAPSHOT_UNLOADED: MutationOutboxSnapshot = {
  rows: EMPTY_ROWS,
  loaded: false,
  loadFailed: false,
};

export const EMPTY_MUTATION_OUTBOX_SNAPSHOT_LOADED: MutationOutboxSnapshot = {
  rows: EMPTY_ROWS,
  loaded: true,
  loadFailed: false,
};

/**
 * One canonical in-memory mirror per user outbox, shared by every mounted
 * `useMutationOutbox` instance. Persistent storage remains the source of truth
 * at launch; this store dedupes the shared read, publishes writes and removes
 * to every subscriber, and fences stale async work across identity changes,
 * unmount of the last subscriber, and test resets.
 */
const states = new Map<string, UserOutboxState>();

const pendingMutations = new Map<string, Promise<void>>();

let storeVersion = 0;

export function getOutboxStoreVersion(): number {
  return storeVersion;
}

export function isOutboxStoreVersion(version: number): boolean {
  return version === storeVersion;
}

export function isOutboxStateActive(state: UserOutboxState): boolean {
  return !state.disposed && states.get(state.userId) === state;
}

export function getOutboxState(userId: string): UserOutboxState | undefined {
  return states.get(userId);
}

export function getOrCreateOutboxState(userId: string): UserOutboxState {
  let state = states.get(userId);
  if (state === undefined) {
    state = {
      userId,
      snapshot: EMPTY_MUTATION_OUTBOX_SNAPSHOT_UNLOADED,
      listeners: new Set(),
      waiters: new Set(),
      generation: 0,
      inFlight: null,
      mutationSeq: 0,
      mutations: new Map(),
      disposed: false,
    };
    states.set(userId, state);
  }
  return state;
}

export function publishOutboxSnapshot(state: UserOutboxState, next: MutationOutboxSnapshot): void {
  if (!isOutboxStateActive(state)) {
    return;
  }
  const current = state.snapshot;
  if (
    next.rows === current.rows &&
    next.loaded === current.loaded &&
    next.loadFailed === current.loadFailed
  ) {
    return;
  }
  state.snapshot = next;
  for (const listener of state.listeners) {
    listener();
  }
}

export function releaseOutboxWaiters(state: UserOutboxState): void {
  const waiters = [...state.waiters];
  state.waiters.clear();
  for (const resolve of waiters) {
    resolve();
  }
}

export function recordOutboxInFlightMutation(
  state: UserOutboxState,
  fingerprint: string,
  mutation: { kind: 'upsert'; row: OutboxRow } | { kind: 'remove' }
): void {
  if (state.inFlight === null) {
    return;
  }
  state.mutationSeq += 1;
  state.mutations.set(fingerprint, { ...mutation, seq: state.mutationSeq });
}

/**
 * Applies in-flight mutations a stale list read could not see: a write that
 * landed after the read started stays visible, and a remove that committed
 * after it started cannot be resurrected by the stale row.
 */
function reconcileLoadedRows(
  state: UserOutboxState,
  loadedRows: OutboxRow[],
  startMutationSeq: number
): OutboxRow[] {
  let hasNewerMutation = false;
  for (const entry of state.mutations.values()) {
    if (entry.seq > startMutationSeq) {
      hasNewerMutation = true;
      break;
    }
  }
  if (!hasNewerMutation) {
    return loadedRows;
  }
  const rowsByFingerprint = new Map<string, OutboxRow>();
  for (const row of loadedRows) {
    rowsByFingerprint.set(row.fingerprint, row);
  }
  for (const [fingerprint, entry] of state.mutations) {
    if (entry.seq > startMutationSeq) {
      if (entry.kind === 'remove') {
        rowsByFingerprint.delete(fingerprint);
      } else {
        rowsByFingerprint.set(fingerprint, entry.row);
      }
    }
  }
  return [...rowsByFingerprint.values()];
}

export function startOutboxLoad(state: UserOutboxState, supersede: boolean): Promise<LoadOutcome> {
  if (!isOutboxStateActive(state)) {
    return Promise.resolve('superseded');
  }
  if (!supersede && state.inFlight !== null) {
    return state.inFlight.promise;
  }
  state.generation += 1;
  const generation = state.generation;
  const startMutationSeq = state.mutationSeq;
  const promise = (async (): Promise<LoadOutcome> => {
    const loadedRows = await listOutboxRows(state.userId);
    if (!isOutboxStateActive(state) || state.generation !== generation) {
      return 'superseded';
    }
    if (state.inFlight?.generation === generation) {
      state.inFlight = null;
    }
    if (loadedRows === null) {
      state.mutations.clear();
      state.mutationSeq = 0;
      publishOutboxSnapshot(state, {
        rows: state.snapshot.rows,
        loaded: true,
        loadFailed: true,
      });
      releaseOutboxWaiters(state);
      return 'failed';
    }
    const rows = reconcileLoadedRows(state, loadedRows, startMutationSeq);
    state.mutations.clear();
    state.mutationSeq = 0;
    publishOutboxSnapshot(state, { rows, loaded: true, loadFailed: false });
    releaseOutboxWaiters(state);
    return 'loaded';
  })();
  state.inFlight = { generation, promise };
  return promise;
}

export function disposeOutboxState(state: UserOutboxState): void {
  if (state.disposed) {
    return;
  }
  state.disposed = true;
  state.generation += 1;
  state.inFlight = null;
  state.mutations.clear();
  state.mutationSeq = 0;
  state.listeners.clear();
  if (states.get(state.userId) === state) {
    states.delete(state.userId);
  }
  releaseOutboxWaiters(state);
}

export function upsertOutboxStateRow(state: UserOutboxState, row: OutboxRow): void {
  if (!isOutboxStateActive(state)) {
    return;
  }
  recordOutboxInFlightMutation(state, row.fingerprint, { kind: 'upsert', row });
  const existingIndex = state.snapshot.rows.findIndex(
    candidate => candidate.fingerprint === row.fingerprint
  );
  const rows = [...state.snapshot.rows];
  if (existingIndex === -1) {
    rows.push(row);
  } else {
    rows[existingIndex] = row;
  }
  publishOutboxSnapshot(state, { ...state.snapshot, rows });
}

export function enqueueOutboxMutation<T>(
  userId: string,
  fingerprint: string,
  task: () => Promise<T>
): Promise<T> {
  const key = `${userId}\u0000${fingerprint}`;
  const previous = pendingMutations.get(key) ?? Promise.resolve();
  const result = (async (): Promise<T> => {
    await previous;
    return task();
  })();
  const settled = (async (): Promise<void> => {
    try {
      await result;
    } catch {
      // The caller observes the rejection; the queue only waits for settlement.
    }
  })();
  pendingMutations.set(key, settled);
  void (async () => {
    await settled;
    if (pendingMutations.get(key) === settled) {
      pendingMutations.delete(key);
    }
  })();
  return result;
}

export function resetOutboxStoreState(): void {
  storeVersion += 1;
  pendingMutations.clear();
  for (const state of states.values()) {
    disposeOutboxState(state);
  }
}
