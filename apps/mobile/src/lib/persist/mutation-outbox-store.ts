import {
  listOutboxRows,
  type OutboxRow,
  removeOutboxRow,
  writeOutboxRow,
} from '@/lib/persist/mutation-outbox';
import {
  activeAttempt,
  EMPTY_OUTBOX_ROWS,
  findOutboxRow,
  isUnusedPhase,
  type OutboxLoadOutcome,
  ownedPhase,
  phaseLoadFailed,
  serializeByFingerprint,
  storeKey,
  type StorePhase,
  withRows,
} from '@/lib/persist/mutation-outbox-store-state';

export type { OutboxLoadOutcome } from '@/lib/persist/mutation-outbox-store-state';

/** A row the caller supplies; the taxonomy is forced by the write helper. */
export type OutboxRowInput = {
  operationKey: string;
  fingerprint: string;
  input: unknown;
};

export type MutationOutboxSnapshot = {
  readonly rows: readonly OutboxRow[];
  readonly loaded: boolean;
};

type StoreListener = () => void;

/** One in-memory outbox store per user, shared by every mounted hook instance. */
const stores = new Map<string, MutationOutboxStore>();

/**
 * Owns the in-memory rows, lifecycle phase, mutation serialization, and pending
 * waiters for one user's persisted outbox. Every hook instance for the same
 * user subscribes to the same store, so a write, remove, refresh, or
 * key-preserving lookup in one instance is visible to all of them.
 */
export class MutationOutboxStore {
  readonly userId: string | undefined;
  private readonly key: string;
  private phase: StorePhase = { kind: 'waiting', reason: 'unstarted', rows: EMPTY_OUTBOX_ROWS };
  private snapshot: MutationOutboxSnapshot = { rows: EMPTY_OUTBOX_ROWS, loaded: false };
  private nextAttemptId = 0;
  private mutationEpoch = 0;
  private waiters: (() => void)[] = [];
  private leases = 0;
  private readonly listeners = new Set<StoreListener>();

  constructor(userId: string | undefined) {
    this.userId = userId;
    this.key = storeKey(userId);
  }

  getSnapshot = (): MutationOutboxSnapshot => this.snapshot;

  subscribe = (listener: StoreListener): (() => void) => {
    if (this.phase.kind === 'retired') {
      this.revive();
    }
    this.listeners.add(listener);
    return () => {
      if (!this.listeners.delete(listener)) {
        return;
      }
      if (this.listeners.size === 0 && this.leases === 0) {
        this.retire();
      }
    };
  };

  /**
   * Pins the store for a headless consumer that never subscribes. Every
   * `retain` must be paired with `release` once the consumer's operations
   * settle, so a per-user store does not stay in the module map for the app
   * lifetime and retain the user's decrypted outbox rows after sign-out.
   */
  retain(): void {
    if (this.phase.kind === 'retired') {
      this.revive();
    }
    this.leases += 1;
  }

  release(): void {
    if (this.leases === 0) {
      return;
    }
    this.leases -= 1;
    if (this.leases === 0 && this.listeners.size === 0 && this.waiters.length === 0) {
      this.retire();
    }
  }

  /**
   * Tracks whether the identity is still resolving. Loading identity holds the
   * store unloaded (and invalidates any load for the previous user); a resolved
   * no-user identity loads immediately with no rows.
   */
  syncIdentity(isLoading: boolean): void {
    if (this.phase.kind === 'retired') {
      this.revive();
    }
    if (isLoading) {
      if (this.phase.kind === 'waiting' && this.phase.reason === 'identity') {
        return;
      }
      this.setPhase({ kind: 'waiting', reason: 'identity', rows: EMPTY_OUTBOX_ROWS });
      return;
    }
    if (this.phase.kind === 'loading' || this.phase.kind === 'loaded') {
      return;
    }
    if (!this.userId) {
      this.setPhase({ kind: 'loaded', rows: EMPTY_OUTBOX_ROWS, failed: false, attempt: null });
      return;
    }
    void this.startLoad(this.userId);
  }

  /** True once the launch load or a refresh settled for this store. */
  waitUntilLoaded(): Promise<void> {
    if (this.phase.kind === 'retired' || this.snapshot.loaded) {
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      this.waiters.push(resolve);
    });
  }

  hasLoadFailed(): boolean {
    return phaseLoadFailed(this.phase);
  }

  isRetired(): boolean {
    return this.phase.kind === 'retired';
  }

  /** Re-reads the rows, joining an in-flight load instead of starting another. */
  reload(): Promise<OutboxLoadOutcome> {
    return this.runLoad();
  }

  refresh(): void {
    void this.reload();
  }

  getStoredOperationKey(fingerprint: string): string | null {
    return findOutboxRow(this.snapshot.rows, fingerprint, 'safe-retry')?.operationKey ?? null;
  }

  writeSafeRetry(row: OutboxRowInput): Promise<string> {
    const userId = this.userId;
    if (!userId) {
      return Promise.resolve(row.operationKey);
    }
    return this.writeRow(userId, row, 'safe-retry');
  }

  writeReconcileFirst(row: OutboxRowInput & { scope: string }): Promise<string> {
    const userId = this.userId;
    if (!userId) {
      return Promise.resolve(row.operationKey);
    }
    return this.writeRow(userId, row, 'reconcile-first');
  }

  remove(fingerprint: string): Promise<boolean> {
    const userId = this.userId;
    if (!userId) {
      return Promise.resolve(true);
    }
    return serializeByFingerprint(this.key, fingerprint, async () => {
      const removed = await removeOutboxRow(userId, fingerprint);
      // Only a committed delete may drop the row: a row that is still stored
      // must stay visible, or its reconcile card vanishes while a relaunch reads
      // the row back.
      const phase = this.phase;
      if (!removed || phase.kind === 'retired') {
        return removed;
      }
      // Fence any in-flight load even when the row was absent in memory: the
      // durable delete still changed what a pre-delete read can return.
      this.mutationEpoch += 1;
      if (phase.rows.some(row => row.fingerprint === fingerprint)) {
        this.updateRows(phase.rows.filter(row => row.fingerprint !== fingerprint));
      }
      return true;
    });
  }

  /** Run once by the creation turn when nothing ever subscribed to the store. */
  retireIfUnused(): void {
    if (
      isUnusedPhase(this.phase) &&
      this.leases === 0 &&
      this.listeners.size === 0 &&
      this.waiters.length === 0
    ) {
      this.retire();
    }
  }

  private runLoad(): Promise<OutboxLoadOutcome> {
    const active = activeAttempt(this.phase);
    if (active !== null) {
      return active.promise;
    }
    if (this.phase.kind === 'retired') {
      return Promise.resolve('superseded');
    }
    if (!this.userId) {
      this.setPhase({ kind: 'loaded', rows: EMPTY_OUTBOX_ROWS, failed: false, attempt: null });
      return Promise.resolve('loaded');
    }
    return this.startLoad(this.userId);
  }

  private startLoad(userId: string): Promise<OutboxLoadOutcome> {
    const id = (this.nextAttemptId += 1);
    // `performLoad` suspends at `listOutboxRows` before touching the phase; the
    // attempt is attached synchronously below so the read owns this phase.
    const promise = this.performLoad(id, userId);
    const attempt = { id, promise };
    const phase = this.phase;
    if (phase.kind === 'waiting') {
      this.setPhase({ kind: 'loading', rows: phase.rows, attempt });
    } else if (phase.kind === 'loading' || phase.kind === 'loaded') {
      this.setPhase({ ...phase, attempt });
    }
    return promise;
  }

  private async performLoad(attemptId: number, userId: string): Promise<OutboxLoadOutcome> {
    const mutationEpoch = this.mutationEpoch;
    const loadedRows = await listOutboxRows(userId);
    const phase = ownedPhase(this.phase, attemptId);
    if (phase === null) {
      return 'superseded';
    }
    if (loadedRows === null) {
      // Marked loaded even though the read failed: `whenLoaded` reports the
      // failure and retries, so a waiter is never left hanging.
      this.setPhase({ kind: 'loaded', rows: phase.rows, failed: true, attempt: null });
      return 'failed';
    }
    if (this.mutationEpoch !== mutationEpoch) {
      // A write or remove committed while this read was in flight. Re-read
      // instead of publishing pre-mutation rows over the newer snapshot.
      return this.performLoad(attemptId, userId);
    }
    this.setPhase({ kind: 'loaded', rows: loadedRows, failed: false, attempt: null });
    return 'loaded';
  }

  private writeRow(
    userId: string,
    row: OutboxRowInput,
    taxonomy: OutboxRow['taxonomy']
  ): Promise<string> {
    // A stored row owns its operationKey: a relaunch reuses a safe-retry key
    // and a reconcile retry POSTs the stored key. Serialize per fingerprint so
    // a concurrent writer observes the first writer's committed key.
    return serializeByFingerprint(this.key, row.fingerprint, async () => {
      const stored = findOutboxRow(this.snapshot.rows, row.fingerprint, taxonomy);
      const operationKey = stored?.operationKey ?? row.operationKey;
      const persisted: OutboxRow = { ...row, operationKey, taxonomy };
      await writeOutboxRow(userId, persisted);
      this.publishRow(persisted);
      return operationKey;
    });
  }

  private publishRow(row: OutboxRow): void {
    const phase = this.phase;
    if (phase.kind === 'retired' || !this.userId) {
      return;
    }
    const rows = phase.rows;
    const index = rows.findIndex(existing => existing.fingerprint === row.fingerprint);
    const nextRows =
      index === -1 ? [...rows, row] : rows.map((existing, i) => (i === index ? row : existing));
    this.mutationEpoch += 1;
    this.updateRows(nextRows);
  }

  private updateRows(rows: readonly OutboxRow[]): void {
    this.setPhase(withRows(this.phase, rows));
  }

  private setPhase(next: StorePhase): void {
    this.phase = next;
    if (next.kind === 'retired') {
      return;
    }
    this.publish(next.rows, next.kind === 'loaded');
  }

  private publish(rows: readonly OutboxRow[], loaded: boolean): void {
    if (this.snapshot.rows === rows && this.snapshot.loaded === loaded) {
      return;
    }
    this.snapshot = { rows, loaded };
    for (const listener of this.listeners) {
      listener();
    }
    if (loaded) {
      this.releaseWaiters();
    }
  }

  private releaseWaiters(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  private retire(): void {
    if (this.phase.kind === 'retired') {
      return;
    }
    const failed = this.hasLoadFailed();
    this.phase = { kind: 'retired', failed };
    if (stores.get(this.key) === this) {
      stores.delete(this.key);
    }
    this.releaseWaiters();
  }

  private revive(): void {
    if (this.phase.kind !== 'retired') {
      return;
    }
    this.phase = { kind: 'waiting', reason: 'unstarted', rows: EMPTY_OUTBOX_ROWS };
    this.snapshot = { rows: EMPTY_OUTBOX_ROWS, loaded: false };
    this.waiters = [];
    if (!stores.has(this.key)) {
      stores.set(this.key, this);
    }
  }
}

export function getMutationOutboxStore(userId: string | undefined): MutationOutboxStore {
  const key = storeKey(userId);
  const existing = stores.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const store = new MutationOutboxStore(userId);
  stores.set(key, store);
  // A caller that creates a store but never subscribes (for example an
  // abandoned render) must not leave it in the module map forever.
  queueMicrotask(() => {
    if (stores.get(key) === store) {
      store.retireIfUnused();
    }
  });
  return store;
}
