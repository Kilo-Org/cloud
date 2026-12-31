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
  private phase: StorePhase = { kind: 'waiting', reason: 'unstarted', rows: EMPTY_OUTBOX_ROWS };
  private snapshot: MutationOutboxSnapshot = { rows: EMPTY_OUTBOX_ROWS, loaded: false };
  private nextAttemptId = 0;
  private mutationEpoch = 0;
  private lifecycleEpoch = 0;
  private pins = 0;
  private readonly leaseReleases: (() => void)[] = [];
  private waiters: (() => void)[] = [];
  private readonly listeners = new Set<StoreListener>();

  constructor(userId: string | undefined) {
    this.userId = userId;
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
      this.maybeRetire();
    };
  };

  /**
   * Keeps the store alive for a headless consumer that does not subscribe
   * (for example the `StartAgent` outbox). The returned release is idempotent;
   * the store retires once no listener or pin remains.
   */
  pin(): () => void {
    if (this.phase.kind === 'retired') {
      this.revive();
    }
    this.pins += 1;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.pins -= 1;
      this.maybeRetire();
    };
  }

  /**
   * Back-compatible lease surface for headless callers. Every `retain` must be
   * paired with `release` once the caller's operations settle.
   */
  retain = (): void => void this.leaseReleases.push(this.pin());
  release = (): void => void this.leaseReleases.pop()?.();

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

  /** Monotonic lifecycle marker; each retirement and revival advances it. */
  getLifecycleEpoch(): number {
    return this.lifecycleEpoch;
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

  async remove(fingerprint: string): Promise<boolean> {
    const userId = this.userId;
    if (!userId) {
      return true;
    }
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
  }

  /** Run once by the creation turn when nothing ever subscribed to the store. */
  retireIfUnused(): void {
    if (
      isUnusedPhase(this.phase) &&
      this.listeners.size === 0 &&
      this.pins === 0 &&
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

  private async writeRow(
    userId: string,
    row: OutboxRowInput,
    taxonomy: OutboxRow['taxonomy']
  ): Promise<string> {
    // The durable write atomically preserves any still-stored row's
    // operationKey under the shared per-fingerprint lock, so pass the caller's
    // key and let the lock read storage. Copying a snapshot key here could
    // resurrect a row removed while this write was in flight.
    const requested: OutboxRow = { ...row, taxonomy };
    const operationKey = await writeOutboxRow(userId, requested);
    this.publishRow({ ...requested, operationKey });
    return operationKey;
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

  private maybeRetire(): void {
    if (this.listeners.size > 0 || this.pins > 0) {
      return;
    }
    this.retire();
  }

  private retire(): void {
    if (this.phase.kind === 'retired') {
      return;
    }
    const failed = this.hasLoadFailed();
    this.lifecycleEpoch += 1;
    this.phase = { kind: 'retired', failed };
    // Do not retain outbox rows and their input payloads for the app lifetime;
    // a revived store reloads them from storage.
    this.snapshot = { rows: EMPTY_OUTBOX_ROWS, loaded: false };
    this.releaseWaiters();
  }

  private revive(): void {
    if (this.phase.kind !== 'retired') {
      return;
    }
    this.lifecycleEpoch += 1;
    this.phase = { kind: 'waiting', reason: 'unstarted', rows: EMPTY_OUTBOX_ROWS };
    this.snapshot = { rows: EMPTY_OUTBOX_ROWS, loaded: false };
    this.waiters = [];
  }
}

/** Test-only reset so suites sharing the module start from a cold store map. */
export function _resetMutationOutboxStoresForTests(): void {
  stores.clear();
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
  // abandoned render) retires it on the next microtask. Retired stores stay
  // in the map so a remounted hook or headless consumer reuses the same
  // instance, but their snapshot rows are cleared on retirement.
  queueMicrotask(() => {
    if (stores.get(key) === store) {
      store.retireIfUnused();
    }
  });
  return store;
}
