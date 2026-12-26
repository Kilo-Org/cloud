import {
  listOutboxRows,
  type OutboxRow,
  removeOutboxRow,
  writeOutboxRow,
} from '@/lib/persist/mutation-outbox';

/** A row the caller supplies; the taxonomy is forced by the write helper. */
export type OutboxRowInput = {
  operationKey: string;
  fingerprint: string;
  input: unknown;
};

/**
 * What one load did: applied its rows, failed to read them, or was superseded
 * by an identity change or retirement and applied nothing.
 */
export type OutboxLoadOutcome = 'loaded' | 'failed' | 'superseded';

export type MutationOutboxSnapshot = {
  readonly rows: readonly OutboxRow[];
  readonly loaded: boolean;
};

type StoreListener = () => void;

const EMPTY_ROWS: readonly OutboxRow[] = Object.freeze([]);

/** One in-memory outbox store per user, shared by every mounted hook instance. */
const stores = new Map<string, MutationOutboxStore>();

function storeKey(userId: string | undefined): string {
  return userId ?? '';
}

/**
 * Owns the in-memory rows, load state, and pending waiters for one user's
 * persisted outbox. Every hook instance for the same user subscribes to the
 * same store, so a write, remove, refresh, or key-preserving lookup in one
 * instance is visible to all of them.
 */
export class MutationOutboxStore {
  readonly userId: string | undefined;
  private readonly key: string;
  private snapshot: MutationOutboxSnapshot = { rows: EMPTY_ROWS, loaded: false };
  private loadFailed = false;
  private loadGeneration = 0;
  private inFlight: Promise<OutboxLoadOutcome> | null = null;
  private waiters: (() => void)[] = [];
  private readonly listeners = new Set<StoreListener>();
  private loading = false;
  private started = false;
  private retired = false;

  constructor(userId: string | undefined) {
    this.userId = userId;
    this.key = storeKey(userId);
  }

  getSnapshot = (): MutationOutboxSnapshot => this.snapshot;

  subscribe = (listener: StoreListener): (() => void) => {
    if (this.retired) {
      this.revive();
    }
    this.listeners.add(listener);
    return () => {
      if (!this.listeners.delete(listener)) {
        return;
      }
      if (this.listeners.size === 0) {
        this.retire();
      }
    };
  };

  /**
   * Tracks whether the identity is still resolving. Loading identity holds the
   * store unloaded (and invalidates any load for the previous user); a resolved
   * no-user identity loads immediately with no rows.
   */
  syncIdentity(isLoading: boolean): void {
    if (this.retired) {
      this.revive();
    }
    if (isLoading) {
      if (this.loading) {
        return;
      }
      this.loading = true;
      this.started = false;
      this.invalidateLoad();
      this.loadFailed = false;
      this.publish(EMPTY_ROWS, false);
      return;
    }
    if (!this.loading && this.started) {
      return;
    }
    this.loading = false;
    this.started = true;
    if (!this.userId) {
      this.invalidateLoad();
      this.loadFailed = false;
      this.publish(EMPTY_ROWS, true);
      return;
    }
    void this.runLoad();
  }

  /** True once the launch load or a refresh settled for this store. */
  waitUntilLoaded(): Promise<void> {
    if (this.snapshot.loaded || this.retired) {
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      this.waiters.push(resolve);
    });
  }

  hasLoadFailed(): boolean {
    return this.loadFailed;
  }

  isRetired(): boolean {
    return this.retired;
  }

  /** Re-reads the rows, joining an in-flight load instead of starting another. */
  reload(): Promise<OutboxLoadOutcome> {
    if (this.retired) {
      return Promise.resolve('superseded');
    }
    return this.runLoad();
  }

  refresh(): void {
    void this.reload();
  }

  getStoredOperationKey(fingerprint: string): string | null {
    const row = this.snapshot.rows.find(
      r => r.fingerprint === fingerprint && r.taxonomy === 'safe-retry'
    );
    return row?.operationKey ?? null;
  }

  async writeSafeRetry(row: OutboxRowInput): Promise<void> {
    if (!this.userId) {
      return;
    }
    // A stored safe-retry row owns its operationKey: a relaunch must reuse it,
    // so a fresh in-memory key must never overwrite the stored one.
    const stored = this.snapshot.rows.find(
      r => r.fingerprint === row.fingerprint && r.taxonomy === 'safe-retry'
    );
    const operationKey = stored?.operationKey ?? row.operationKey;
    const persisted: OutboxRow = { ...row, operationKey, taxonomy: 'safe-retry' };
    await writeOutboxRow(this.userId, persisted);
    this.publishRow(persisted);
  }

  async writeReconcileFirst(row: OutboxRowInput & { scope: string }): Promise<string> {
    if (!this.userId) {
      return row.operationKey;
    }
    // A stored reconcile-first row owns its operationKey: a "Sync now" that
    // races a crash row must not replace the stored key with a fresh in-memory
    // key, or the reconcile retry would POST the wrong key. The resolved key is
    // returned so the caller POSTs the row's own key.
    const stored = this.snapshot.rows.find(
      r => r.fingerprint === row.fingerprint && r.taxonomy === 'reconcile-first'
    );
    const operationKey = stored?.operationKey ?? row.operationKey;
    const persisted: OutboxRow = { ...row, operationKey, taxonomy: 'reconcile-first' };
    await writeOutboxRow(this.userId, persisted);
    this.publishRow(persisted);
    return operationKey;
  }

  async remove(fingerprint: string): Promise<boolean> {
    if (!this.userId) {
      return true;
    }
    const removed = await removeOutboxRow(this.userId, fingerprint);
    // Only a committed delete may drop the row: a row that is still stored
    // must stay visible, or its reconcile card vanishes while a relaunch reads
    // the row back.
    if (!removed || this.retired) {
      return removed;
    }
    if (this.snapshot.rows.some(row => row.fingerprint === fingerprint)) {
      this.publish(
        this.snapshot.rows.filter(row => row.fingerprint !== fingerprint),
        this.snapshot.loaded
      );
    }
    return true;
  }

  private async runLoad(): Promise<OutboxLoadOutcome> {
    if (this.inFlight) {
      return this.inFlight;
    }
    const promise = this.performLoad();
    this.inFlight = promise;
    try {
      return await promise;
    } finally {
      if (this.inFlight === promise) {
        this.inFlight = null;
      }
    }
  }

  private async performLoad(): Promise<OutboxLoadOutcome> {
    this.loadGeneration += 1;
    const generation = this.loadGeneration;
    if (!this.userId) {
      this.loadFailed = false;
      this.publish(EMPTY_ROWS, true);
      return 'loaded';
    }
    const loadedRows = await listOutboxRows(this.userId);
    if (this.retired || this.loadGeneration !== generation) {
      return 'superseded';
    }
    if (loadedRows === null) {
      // Marked loaded even though the read failed: `whenLoaded` reports the
      // failure and retries, so a waiter is never left hanging.
      this.loadFailed = true;
      this.publish(this.snapshot.rows, true);
      return 'failed';
    }
    this.loadFailed = false;
    this.publish(loadedRows, true);
    return 'loaded';
  }

  private publishRow(row: OutboxRow): void {
    if (this.retired || !this.userId) {
      return;
    }
    const index = this.snapshot.rows.findIndex(
      existing => existing.fingerprint === row.fingerprint
    );
    const rows =
      index === -1
        ? [...this.snapshot.rows, row]
        : this.snapshot.rows.map((existing, i) => (i === index ? row : existing));
    this.publish(rows, this.snapshot.loaded);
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

  private invalidateLoad(): void {
    this.loadGeneration += 1;
    this.inFlight = null;
  }

  private retire(): void {
    if (this.retired) {
      return;
    }
    this.retired = true;
    this.invalidateLoad();
    if (stores.get(this.key) === this) {
      stores.delete(this.key);
    }
    this.releaseWaiters();
  }

  private revive(): void {
    if (!this.retired) {
      return;
    }
    this.retired = false;
    this.snapshot = { rows: EMPTY_ROWS, loaded: false };
    this.loadFailed = false;
    this.invalidateLoad();
    this.waiters = [];
    this.loading = false;
    this.started = false;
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
  return store;
}
