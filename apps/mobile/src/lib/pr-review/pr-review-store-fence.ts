import { readStoredValueForUpdate } from '@/lib/auth/secure-store-value';

import {
  clearDurableFence,
  type DurableFenceSlot,
  type DurableMarkerSlot,
  type DurableMarkerStatus,
  type PrReviewStoreKv,
  readDurableMarker,
  writeDurableFence,
  writeDurableMarker,
} from './pr-review-store-durable';

export type { PrReviewStoreKv } from './pr-review-store-durable';

export type LegacyMigrationStatus = 'ok' | 'unreadable' | 'error';
export type LegacyMigrationMarkerStatus = DurableMarkerStatus;
export type ClearFenceStatus = DurableMarkerStatus;
export type ClearedScopeStatus = 'empty' | 'non-empty' | 'unreadable';

const KV_CLEAR_RETRY_DELAYS_MS = [250, 500, 1000] as const;

/** Durable marker and fence key derivations shared by every PR review store. */
export function prReviewStoreKeys(baseKey: string) {
  return {
    legacyMigrationScope: `${baseKey}:legacy-migration`,
    legacyMigrationMarkerKey: 'migrated',
    durableLegacyMigrationMarkerKey: `${baseKey}-legacy-migration-done`,
    clearPendingMarkerKey: `${baseKey}-clear-pending`,
    clearFenceScope: `${baseKey}:clear-fence`,
    clearFenceKey: 'pending',
    // In-memory queue for fence writes and removals. Clears and read-side fence
    // reconciliation both mutate the two fence stores, so serializing them
    // keeps a stale reconciliation from deleting a newer failed clear's fence.
    clearFenceChainKey: `${baseKey}:clear-fence-chain`,
  };
}

async function delayMs(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setTimeout(() => {
    resolve(undefined);
  }, ms);
  await promise;
}

type StoreFenceConfig = {
  baseKey: string;
  /** Every KV scope that holds store data and must be cleared together. */
  dataScopes: readonly string[];
};

// Single-flight reconciliation of a durable clear fence. Concurrent readers
// and mutations share one in-flight check so a mutation cannot clear a stale
// fence and publish new data while another caller's reconciliation is still
// inspecting the scope and would misread that data as surviving prior-account
// entries and latch `clearBlocked`.
type ClearFenceReconciliation = {
  readonly epoch: number;
  readonly promise: Promise<boolean>;
};

/**
 * Parameterized account-boundary state machine for a PR review store: legacy
 * migration marker/fence persistence, clear-fence reconciliation, the
 * fail-closed latch, migration single-flight, and multi-scope clear retries.
 * Each store gets its own instance keyed by its existing storage base key.
 */
export function createPrReviewStoreFence({ baseKey, dataScopes }: StoreFenceConfig) {
  const keys = prReviewStoreKeys(baseKey);
  const legacySlot: DurableMarkerSlot = {
    durableKey: keys.durableLegacyMigrationMarkerKey,
    scope: keys.legacyMigrationScope,
    key: keys.legacyMigrationMarkerKey,
  };
  const fenceSlot: DurableFenceSlot = {
    durableKey: keys.clearPendingMarkerKey,
    scope: keys.clearFenceScope,
    key: keys.clearFenceKey,
    chainKey: keys.clearFenceChainKey,
  };

  // Account-boundary epoch: `beginClear` bumps it synchronously so any read,
  // migration, or queued mutation started before a clear discards its work.
  let clearEpoch = 0;
  let clearsInFlight = 0;
  // Fail-closed latch for a clear that could not confirm both deletions.
  let clearBlocked = false;
  // Whether the durable clear-pending marker has been checked for this process
  // (or superseded by a successful clear). Absence is memoized so hot reads do
  // not hit the keychain; a later clear resets it.
  let clearMarkerChecked = false;
  // Legacy SecureStore migration state. The legacy value migrates into
  // encrypted-KV once per process/account.
  let legacyMigrationDone = false;
  let legacyMigrationPromise: Promise<LegacyMigrationStatus> | null = null;
  let clearFenceReconciliation: ClearFenceReconciliation | null = null;

  // A marker that cannot be read cannot prove the legacy value was already
  // consumed; fail closed instead of replaying it over newer state.
  function readLegacyMigrationMarker(
    kv: PrReviewStoreKv | null
  ): Promise<LegacyMigrationMarkerStatus> {
    return readDurableMarker(legacySlot, kv);
  }

  function markLegacyMigration(kv: PrReviewStoreKv | null): Promise<boolean> {
    return writeDurableMarker(legacySlot, kv);
  }

  function writeClearFence(kv: PrReviewStoreKv | null): Promise<boolean> {
    return writeDurableFence(fenceSlot, kv);
  }

  function readClearFence(kv: PrReviewStoreKv | null): Promise<ClearFenceStatus> {
    return readDurableMarker(fenceSlot, kv);
  }

  function clearClearFence(
    kv: PrReviewStoreKv | null,
    isStale: () => boolean = () => false
  ): Promise<boolean> {
    return clearDurableFence(fenceSlot, kv, isStale);
  }

  // Proves whether a fence-protected clear actually landed: no data survived
  // in any KV data scope and no legacy value survived in SecureStore. Without
  // KV the scopes cannot be inspected, and any read failure cannot prove the
  // previous account's data is gone; both report `unreadable` so callers fail
  // closed transiently instead of latching or removing the fence.
  async function clearedScopeStatus(kv: PrReviewStoreKv | null): Promise<ClearedScopeStatus> {
    if (!kv) {
      return 'unreadable';
    }
    try {
      for (const scope of dataScopes) {
        // eslint-disable-next-line no-await-in-loop -- each scope must be inspected before deciding the clear landed
        const entries = await kv.listEntries(scope);
        if (entries.length > 0) {
          return 'non-empty';
        }
      }
    } catch {
      return 'unreadable';
    }
    const legacy = await readStoredValueForUpdate(baseKey);
    if (legacy.status === 'unreadable') {
      return 'unreadable';
    }
    return legacy.value === null || legacy.value.length === 0 ? 'empty' : 'non-empty';
  }

  async function reconcileClearFence(
    startClearEpoch: number,
    kv: PrReviewStoreKv | null
  ): Promise<boolean> {
    const fence = await readClearFence(kv);
    if (startClearEpoch !== clearEpoch) {
      return true;
    }
    if (fence === 'unreadable') {
      // The fence cannot prove the previous clear landed; fail closed and
      // retry the read on a later call.
      return true;
    }
    if (fence === 'absent') {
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
      // The fence could not be removed, so writes must stay blocked and a
      // later call must retry removal instead of treating the fence as checked.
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

  function isClearBlocked(startClearEpoch: number, kv: PrReviewStoreKv | null): Promise<boolean> {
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

  // Single-flight legacy migration shared by every store.
  function migrateLegacyForRead(
    startClearEpoch: number,
    attempt: () => Promise<LegacyMigrationStatus>
  ): Promise<LegacyMigrationStatus> {
    if (legacyMigrationDone || startClearEpoch !== clearEpoch) {
      return Promise.resolve('ok');
    }
    if (legacyMigrationPromise) {
      return legacyMigrationPromise;
    }
    const promise = attempt();
    legacyMigrationPromise = promise;
    // eslint-disable-next-line eslint-plugin-promise/prefer-await-to-then -- clear the single-flight slot when this attempt settles
    void promise.finally(() => {
      if (legacyMigrationPromise === promise) {
        legacyMigrationPromise = null;
      }
    });
    return promise;
  }

  // Mirrors deleteStoredValueWithRetry's cadence: a scope clear that gives up
  // after one attempt leaves durable data behind for the next account to read.
  async function clearKvScopeWithRetry(kv: PrReviewStoreKv): Promise<void> {
    for (const retryDelayMs of KV_CLEAR_RETRY_DELAYS_MS) {
      try {
        for (const scope of dataScopes) {
          // eslint-disable-next-line no-await-in-loop -- every data scope clears in the same attempt
          await kv.clearScope(scope);
        }
        return;
      } catch {
        // eslint-disable-next-line no-await-in-loop -- backoff between attempts
        await delayMs(retryDelayMs);
      }
    }
    for (const scope of dataScopes) {
      // eslint-disable-next-line no-await-in-loop -- final attempt clears every data scope
      await kv.clearScope(scope);
    }
  }

  return {
    readLegacyMigrationMarker,
    markLegacyMigration,
    writeClearFence,
    readClearFence,
    clearClearFence,
    clearedScopeStatus,
    isClearBlocked,
    migrateLegacyForRead,
    clearKvScopeWithRetry,
    getClearEpoch: (): number => clearEpoch,
    isStale: (startClearEpoch: number): boolean => startClearEpoch !== clearEpoch,
    isClearLatched: (): boolean => clearBlocked,
    isClearInFlight: (): boolean => clearsInFlight > 0,
    isFenced: (startClearEpoch: number): boolean =>
      startClearEpoch !== clearEpoch || clearBlocked || clearsInFlight > 0,
    isLegacyMigrationDone: (): boolean => legacyMigrationDone,
    markLegacyMigrationDone: (): void => {
      legacyMigrationDone = true;
    },
    beginClear: (): void => {
      clearsInFlight += 1;
      clearEpoch += 1;
      clearMarkerChecked = false;
      clearFenceReconciliation = null;
      legacyMigrationDone = true;
      legacyMigrationPromise = null;
    },
    endClear: (): void => {
      clearsInFlight -= 1;
    },
    blockClear: (): void => {
      clearBlocked = true;
      clearMarkerChecked = true;
      legacyMigrationDone = true;
    },
    releaseClear: (markerChecked: boolean): void => {
      clearBlocked = false;
      clearMarkerChecked = markerChecked;
      legacyMigrationDone = true;
    },
    resetForTests: (): void => {
      clearEpoch += 1;
      clearsInFlight = 0;
      clearBlocked = false;
      clearMarkerChecked = false;
      clearFenceReconciliation = null;
      legacyMigrationDone = false;
      legacyMigrationPromise = null;
    },
  };
}
