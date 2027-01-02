import {
  type ClearedScopeStatus,
  type ClearFenceStatus,
  createPrReviewStoreFencePersistence,
  type LegacyMigrationMarkerStatus,
  type LegacyMigrationStatus,
  type StoreFenceKv,
} from './pr-review-store-fence-persistence';

export type { LegacyMigrationStatus, StoreFenceKv } from './pr-review-store-fence-persistence';

type ClearFenceReconciliation = {
  readonly epoch: number;
  readonly promise: Promise<boolean>;
};

type PrReviewStoreFence = {
  readLegacyMigrationMarker: (kv: StoreFenceKv) => Promise<LegacyMigrationMarkerStatus>;
  markLegacyMigration: (kv: StoreFenceKv | null) => Promise<boolean>;
  writeClearFence: (kv: StoreFenceKv | null) => Promise<boolean>;
  readClearFence: (kv: StoreFenceKv | null) => Promise<ClearFenceStatus>;
  clearClearFence: (kv: StoreFenceKv | null, isStale?: () => boolean) => Promise<boolean>;
  clearedScopeStatus: (kv: StoreFenceKv | null) => Promise<ClearedScopeStatus>;
  clearDataScopesWithRetry: (kv: StoreFenceKv) => Promise<void>;
  currentEpoch: () => number;
  isStale: (startEpoch: number) => boolean;
  isInvalidated: (startEpoch: number) => boolean;
  isFenced: (startEpoch: number) => boolean;
  isBlockedNow: () => boolean;
  isClearLatched: () => boolean;
  isClearBlocked: (startEpoch: number, kv: StoreFenceKv | null) => Promise<boolean>;
  beginClear: () => void;
  endClear: () => void;
  recordClearFailure: (
    kv: StoreFenceKv | null,
    legacyDeleteFailed: boolean,
    clearFenceAlreadyPersisted?: boolean
  ) => Promise<{ clearFencePersisted: boolean; legacyMarkerPersisted: boolean }>;
  recordClearSuccess: (kv: StoreFenceKv | null) => Promise<boolean>;
  isLegacyMigrationDone: () => boolean;
  markLegacyMigrationDone: () => void;
  runLegacyMigrationForRead: (
    attempt: () => Promise<LegacyMigrationStatus>
  ) => Promise<LegacyMigrationStatus>;
  resetStateForTests: () => void;
};

/**
 * Builds the shared account-boundary clear-fence and legacy-migration protocol
 * for one PR-review persistent store. Every key is derived from the store's
 * existing `scopeKey` prefix so both stores keep their persisted layout.
 */
export function createPrReviewStoreFence(
  scopeKey: string,
  extraDataScopes: readonly string[] = []
): PrReviewStoreFence {
  const {
    readLegacyMigrationMarker,
    markLegacyMigration,
    writeClearFence,
    readClearFence,
    clearClearFence,
    clearedScopeStatus,
    clearDataScopesWithRetry,
  } = createPrReviewStoreFencePersistence(scopeKey, extraDataScopes);

  // Monotonic account-boundary epoch. Clears and test resets bump it
  // synchronously, so any read, migration, or queued write started before a
  // clear can detect the boundary move and discard its work instead of
  // publishing the previous account's data.
  let clearEpoch = 0;
  // Number of clears currently in flight. A read started while a clear is
  // pending must not observe the previous account's data before it is deleted.
  let clearsInFlight = 0;
  // Process-lifetime fail-closed latch for a clear that could not confirm both
  // durable deletions. While set, reads return empty/unreadable and writes
  // abort. A later clear that lands releases it.
  let clearBlocked = false;
  // Whether the durable clear-pending marker has been checked for this process
  // (or superseded by a successful clear). Absence is memoized so hot reads do
  // not hit the keychain; a later clear resets it.
  let clearMarkerChecked = false;
  // Single-flight reconciliation of a durable clear fence. Concurrent readers
  // and writes share one in-flight check so a write cannot clear a stale fence
  // and publish new data while another caller's reconciliation is still
  // inspecting the scope and would misread that data as surviving prior-account
  // data and latch `clearBlocked`.
  let clearFenceReconciliation: ClearFenceReconciliation | null = null;
  // Legacy migration state: the monolithic blob migrates into the KV store once
  // per process/account; the legacy key is deleted only after the write lands.
  let legacyMigrationDone = false;
  let legacyMigrationPromise: Promise<LegacyMigrationStatus> | null = null;

  async function reconcileClearFence(
    startClearEpoch: number,
    kv: StoreFenceKv | null
  ): Promise<boolean> {
    const fenceStatus = await readClearFence(kv);
    if (startClearEpoch !== clearEpoch) {
      return true;
    }
    if (fenceStatus === 'unreadable') {
      // The fence cannot prove the previous clear landed; fail closed and retry
      // the read on a later call.
      return true;
    }
    if (fenceStatus === 'absent') {
      clearMarkerChecked = true;
      return false;
    }
    // A fence survived. If the data it guarded is actually gone, the clear
    // landed (only its marker outlived it) and the stale fence must not block
    // the next account's reads; remove it and continue.
    const cleared = await clearedScopeStatus(kv);
    if (startClearEpoch !== clearEpoch) {
      return true;
    }
    if (clearBlocked || clearMarkerChecked) {
      // Another path settled the fence while this check awaited the scope; do
      // not latch blocked based on state published after that settlement.
      return clearBlocked;
    }
    if (cleared === 'unreadable') {
      // A transient read failure cannot prove the fence stale: fail closed now
      // and retry on a later call instead of latching this process blocked.
      return true;
    }
    if (cleared === 'non-empty') {
      clearBlocked = true;
      clearMarkerChecked = true;
      return true;
    }
    if (!(await clearClearFence(kv, () => startClearEpoch !== clearEpoch))) {
      // The fence could not be removed, so writes must stay blocked and a later
      // call must retry removal instead of treating the fence as checked.
      return true;
    }
    if (startClearEpoch !== clearEpoch) {
      return true;
    }
    clearMarkerChecked = true;
    return false;
  }

  async function trackClearFenceReconciliation(entry: ClearFenceReconciliation): Promise<boolean> {
    try {
      return await entry.promise;
    } finally {
      if (clearFenceReconciliation === entry) {
        clearFenceReconciliation = null;
      }
    }
  }

  function isClearBlocked(startClearEpoch: number, kv: StoreFenceKv | null): Promise<boolean> {
    if (startClearEpoch !== clearEpoch || clearBlocked) {
      return Promise.resolve(true);
    }
    if (clearMarkerChecked) {
      return Promise.resolve(false);
    }
    const inFlight = clearFenceReconciliation;
    if (inFlight?.epoch === clearEpoch) {
      return inFlight.promise;
    }
    const entry: ClearFenceReconciliation = {
      epoch: clearEpoch,
      promise: reconcileClearFence(startClearEpoch, kv),
    };
    clearFenceReconciliation = entry;
    return trackClearFenceReconciliation(entry);
  }

  async function trackLegacyMigration(
    attempt: Promise<LegacyMigrationStatus>
  ): Promise<LegacyMigrationStatus> {
    try {
      return await attempt;
    } finally {
      if (legacyMigrationPromise === attempt) {
        legacyMigrationPromise = null;
      }
    }
  }

  function runLegacyMigrationForRead(
    attempt: () => Promise<LegacyMigrationStatus>
  ): Promise<LegacyMigrationStatus> {
    if (legacyMigrationDone) {
      return Promise.resolve('ok');
    }
    if (legacyMigrationPromise) {
      return legacyMigrationPromise;
    }
    const promise = attempt();
    legacyMigrationPromise = promise;
    return trackLegacyMigration(promise);
  }

  // Callers must durably persist the clear fence with `writeClearFence(kv)`
  // right after this synchronous invalidation and before deleting any data, so
  // a process restart mid-clear still sees the fence.
  function beginClear(): void {
    // Fence first: a concurrent read must not return the prior account's data
    // while deletion is in flight, and a concurrent migration must not
    // repopulate the scope.
    clearsInFlight += 1;
    clearEpoch += 1;
    clearMarkerChecked = false;
    clearFenceReconciliation = null;
    legacyMigrationDone = true;
    legacyMigrationPromise = null;
  }

  function endClear(): void {
    clearsInFlight -= 1;
  }

  async function recordClearFailure(
    kv: StoreFenceKv | null,
    legacyDeleteFailed: boolean,
    clearFenceAlreadyPersisted = false
  ): Promise<{ clearFencePersisted: boolean; legacyMarkerPersisted: boolean }> {
    // Fail closed in this process and persist the fence for the next launch:
    // the surviving data belongs to the cleared account, and a surviving legacy
    // blob must never migrate into the cleared scope.
    clearBlocked = true;
    clearMarkerChecked = true;
    legacyMigrationDone = true;
    // Callers write the fence before starting deletion so a crash mid-clear
    // cannot leave the data unfenced. Skip the redundant rewrite when that
    // pre-delete write already landed; retry it when it did not.
    const clearFencePersisted = clearFenceAlreadyPersisted || (await writeClearFence(kv));
    // A surviving legacy map must never migrate into the cleared scope; record
    // its consumption in both marker stores.
    const legacyMarkerPersisted = legacyDeleteFailed ? await markLegacyMigration(kv) : true;
    return { clearFencePersisted, legacyMarkerPersisted };
  }

  async function recordClearSuccess(kv: StoreFenceKv | null): Promise<boolean> {
    // Both durable deletions landed; release the fence and remove its markers.
    // A refused marker removal leaves the fence in place, so the fence check
    // stays unchecked: the next read or write retries removal instead of
    // writing new data under the surviving fence.
    const fenceCleared = await clearClearFence(kv);
    clearBlocked = false;
    clearMarkerChecked = fenceCleared;
    legacyMigrationDone = true;
    return fenceCleared;
  }

  function resetStateForTests(): void {
    clearEpoch += 1;
    clearsInFlight = 0;
    clearBlocked = false;
    clearMarkerChecked = false;
    clearFenceReconciliation = null;
    legacyMigrationDone = false;
    legacyMigrationPromise = null;
  }

  return {
    readLegacyMigrationMarker,
    markLegacyMigration,
    writeClearFence,
    readClearFence,
    clearClearFence,
    clearedScopeStatus,
    clearDataScopesWithRetry,
    currentEpoch: () => clearEpoch,
    isStale: startEpoch => startEpoch !== clearEpoch,
    isInvalidated: startEpoch => startEpoch !== clearEpoch || clearsInFlight > 0,
    isFenced: startEpoch => startEpoch !== clearEpoch || clearBlocked || clearsInFlight > 0,
    isBlockedNow: () => clearBlocked || clearsInFlight > 0,
    isClearLatched: () => clearBlocked,
    isClearBlocked,
    beginClear,
    endClear,
    recordClearFailure,
    recordClearSuccess,
    isLegacyMigrationDone: () => legacyMigrationDone,
    markLegacyMigrationDone: () => {
      legacyMigrationDone = true;
    },
    runLegacyMigrationForRead,
    resetStateForTests,
  };
}
