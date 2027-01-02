import {
  delayMs,
  deletePendingClearMarker,
  readPendingClearMarker,
  readStoredValueForUpdate,
  RETRY_DELAYS_MS,
  writePendingClearMarker,
} from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';

/** The encrypted-KV calls the fence protocol uses, kept structural so callers
 * keep their own lazy-import types without pulling in the SQLCipher chain. */
export type StoreFenceKv = {
  getItem: (scope: string, k: string) => Promise<string | null>;
  setItem: (scope: string, k: string, v: string) => Promise<void>;
  clearScope: (scope: string) => Promise<void>;
  listEntries: (scope: string) => Promise<{ k: string; updatedAt: number }[]>;
};

export type LegacyMigrationStatus = 'ok' | 'unreadable' | 'error';
export type LegacyMigrationMarkerStatus = 'present' | 'absent' | 'unreadable';
export type ClearFenceStatus = 'present' | 'absent' | 'unreadable';
export type ClearedScopeStatus = 'empty' | 'non-empty' | 'unreadable';

const LEGACY_MIGRATION_MARKER_KEY = 'migrated';
const CLEAR_FENCE_KEY = 'pending';

/**
 * Owns the durable clear-fence and legacy-migration marker stores for one
 * PR-review persistent store. Every key is derived from the store's existing
 * `scopeKey` prefix so both stores keep their persisted layout.
 */
export function createPrReviewStoreFencePersistence(
  scopeKey: string,
  extraDataScopes: readonly string[] = []
) {
  const legacyMigrationScope = `${scopeKey}:legacy-migration`;
  const durableLegacyMigrationMarkerKey = `${scopeKey}-legacy-migration-done`;
  const clearPendingMarkerKey = `${scopeKey}-clear-pending`;
  const clearFenceScope = `${scopeKey}:clear-fence`;
  // In-memory queue for fence writes and removals. Clears and read-side fence
  // reconciliation both mutate the two fence stores, so serializing them keeps
  // a stale reconciliation from deleting a fence a newer failed clear wrote.
  const clearFenceChainKey = `${scopeKey}:clear-fence-chain`;
  const dataScopes = [scopeKey, ...extraDataScopes];

  async function readLegacyMigrationMarker(kv: StoreFenceKv): Promise<LegacyMigrationMarkerStatus> {
    const durable = await readPendingClearMarker(durableLegacyMigrationMarkerKey);
    if (durable.status === 'unreadable') {
      // A marker that cannot be read cannot prove the legacy blob was already
      // consumed; fail closed instead of replaying it over newer state.
      return 'unreadable';
    }
    if (durable.value !== null) {
      return 'present';
    }
    try {
      return (await kv.getItem(legacyMigrationScope, LEGACY_MIGRATION_MARKER_KEY)) !== null
        ? 'present'
        : 'absent';
    } catch {
      return 'unreadable';
    }
  }

  async function markLegacyMigration(kv: StoreFenceKv | null): Promise<boolean> {
    if (await writePendingClearMarker(durableLegacyMigrationMarkerKey)) {
      return true;
    }
    if (!kv) {
      return false;
    }
    try {
      await kv.setItem(legacyMigrationScope, LEGACY_MIGRATION_MARKER_KEY, '1');
      return true;
    } catch {
      return false;
    }
  }

  // Persists the clear fence in the durable SecureStore marker, falling back to
  // a separate encrypted-KV scope when the keychain refuses the write. The
  // fence scope survives `clearScope(scopeKey)`, so a failed scope clear cannot
  // delete the record that proves it failed.
  function writeClearFence(kv: StoreFenceKv | null): Promise<boolean> {
    return chainSave(clearFenceChainKey, async () => {
      if (await writePendingClearMarker(clearPendingMarkerKey)) {
        return true;
      }
      if (!kv) {
        return false;
      }
      try {
        await kv.setItem(clearFenceScope, CLEAR_FENCE_KEY, '1');
        return true;
      } catch {
        return false;
      }
    });
  }

  async function readClearFence(kv: StoreFenceKv | null): Promise<ClearFenceStatus> {
    const durable = await readPendingClearMarker(clearPendingMarkerKey);
    if (durable.status === 'unreadable') {
      return 'unreadable';
    }
    if (durable.value !== null) {
      return 'present';
    }
    if (!kv) {
      return 'absent';
    }
    try {
      const fallback = await kv.getItem(clearFenceScope, CLEAR_FENCE_KEY);
      return fallback !== null ? 'present' : 'absent';
    } catch {
      return 'unreadable';
    }
  }

  // Removes both fence stores and reports whether both removals landed. A clear
  // that successfully deleted its data but could not remove the fence leaves the
  // marker for the next launch's reconciliation instead of failing the clear.
  // Runs on the fence queue so a clear's new fence write and a read-side removal
  // are ordered; when `isStale` is provided the removal also aborts if a later
  // account-boundary clear started, so stale reconciliation never removes a newer
  // clear's fence.
  function clearClearFence(
    kv: StoreFenceKv | null,
    isStale: () => boolean = () => false
  ): Promise<boolean> {
    return chainSave(clearFenceChainKey, async () => {
      if (isStale()) {
        return false;
      }
      const durable = await readPendingClearMarker(clearPendingMarkerKey);
      if (isStale()) {
        return false;
      }
      if (durable.status === 'unreadable') {
        return false;
      }
      if (!kv) {
        // Without KV we cannot inspect or clear the fallback fence. A durable
        // fence that survived a failed KV clear still guards entries we cannot
        // verify, so leave it for a launch where encrypted KV loads.
        return durable.value === null;
      }
      let fencePresent = false;
      try {
        fencePresent = (await kv.getItem(clearFenceScope, CLEAR_FENCE_KEY)) !== null;
      } catch {
        return false;
      }
      if (isStale()) {
        return false;
      }
      let durableCleared = true;
      if (durable.value !== null) {
        durableCleared = await deletePendingClearMarker(clearPendingMarkerKey);
      }
      if (isStale()) {
        return false;
      }
      if (!fencePresent) {
        return durableCleared;
      }
      try {
        await kv.clearScope(clearFenceScope);
        return durableCleared;
      } catch {
        return false;
      }
    });
  }

  // Proves whether a fence-protected clear actually landed: no entry survived in
  // any of the store's KV scopes and no legacy blob survived in SecureStore.
  // Without KV the scopes cannot be inspected, and any read failure cannot prove
  // the previous account's data is gone; both report `unreadable` so callers
  // fail closed transiently instead of latching or removing the fence.
  async function clearedScopeStatus(kv: StoreFenceKv | null): Promise<ClearedScopeStatus> {
    if (!kv) {
      return 'unreadable';
    }
    try {
      for (const scope of dataScopes) {
        // eslint-disable-next-line no-await-in-loop -- inspect data scopes in order and stop on the first surviving entry
        const entries = await kv.listEntries(scope);
        if (entries.length > 0) {
          return 'non-empty';
        }
      }
    } catch {
      return 'unreadable';
    }
    const legacy = await readStoredValueForUpdate(scopeKey);
    if (legacy.status === 'unreadable') {
      return 'unreadable';
    }
    return legacy.value === null || legacy.value.length === 0 ? 'empty' : 'non-empty';
  }

  // Mirrors deleteStoredValueWithRetry's cadence: a scope clear that gives up
  // after one attempt leaves durable entries behind for the next account to read.
  async function clearDataScopesWithRetry(kv: StoreFenceKv): Promise<void> {
    for (const retryDelayMs of RETRY_DELAYS_MS) {
      try {
        for (const scope of dataScopes) {
          // eslint-disable-next-line no-await-in-loop -- clear each data scope in order before reporting success
          await kv.clearScope(scope);
        }
        return;
      } catch {
        // eslint-disable-next-line no-await-in-loop -- backoff between attempts
        await delayMs(retryDelayMs);
      }
    }
    for (const scope of dataScopes) {
      // eslint-disable-next-line no-await-in-loop -- clear each data scope in order so failure propagates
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
    clearDataScopesWithRetry,
  };
}
