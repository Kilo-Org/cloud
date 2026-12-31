import {
  deletePendingClearMarker,
  readPendingClearMarker,
  readStoredValueForUpdate,
  writePendingClearMarker,
} from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';

/** The encrypted-KV calls this module uses, kept structural so the lazy import
 * never pulls the native SQLCipher chain into this module's types. */
export type RecentPrsKv = {
  getItem: (scope: string, k: string) => Promise<string | null>;
  setItem: (scope: string, k: string, v: string) => Promise<void>;
  clearScope: (scope: string) => Promise<void>;
  listEntries: (scope: string) => Promise<{ k: string; updatedAt: number }[]>;
};

/**
 * Storage identity for one PR-review persistent store's account-boundary
 * protocol. Derived from the store's primary storage key so every durable
 * marker, fallback KV scope, and fence chain key stays byte-for-byte stable.
 */
export type PrReviewFenceStore = {
  readonly storageKey: string;
  readonly legacyMigrationScope: string;
  readonly legacyMigrationMarkerKey: string;
  readonly durableLegacyMigrationMarkerKey: string;
  readonly clearPendingMarkerKey: string;
  readonly clearFenceScope: string;
  readonly clearFenceKey: string;
  readonly clearFenceChainKey: string;
  readonly inspectedScopes: readonly string[];
};

export function createPrReviewFenceStore(
  storageKey: string,
  extraInspectedScopes: readonly string[] = []
): PrReviewFenceStore {
  return {
    storageKey,
    legacyMigrationScope: `${storageKey}:legacy-migration`,
    legacyMigrationMarkerKey: 'migrated',
    durableLegacyMigrationMarkerKey: `${storageKey}-legacy-migration-done`,
    clearPendingMarkerKey: `${storageKey}-clear-pending`,
    clearFenceScope: `${storageKey}:clear-fence`,
    clearFenceKey: 'pending',
    clearFenceChainKey: `${storageKey}:clear-fence-chain`,
    inspectedScopes: [storageKey, ...extraInspectedScopes],
  };
}

export async function readLegacyMigrationMarker(
  kv: RecentPrsKv,
  store: PrReviewFenceStore
): Promise<'present' | 'absent' | 'unreadable'> {
  const durable = await readPendingClearMarker(store.durableLegacyMigrationMarkerKey);
  if (durable.status === 'unreadable') {
    // A marker that cannot be read cannot prove the legacy blob was already
    // consumed; fail closed instead of replaying it over newer state.
    return 'unreadable';
  }
  if (durable.value !== null) {
    return 'present';
  }
  try {
    return (await kv.getItem(store.legacyMigrationScope, store.legacyMigrationMarkerKey)) !== null
      ? 'present'
      : 'absent';
  } catch {
    return 'unreadable';
  }
}

export async function markLegacyMigration(
  kv: RecentPrsKv | null,
  store: PrReviewFenceStore
): Promise<boolean> {
  if (await writePendingClearMarker(store.durableLegacyMigrationMarkerKey)) {
    return true;
  }
  if (!kv) {
    return false;
  }
  try {
    await kv.setItem(store.legacyMigrationScope, store.legacyMigrationMarkerKey, '1');
    return true;
  } catch {
    return false;
  }
}

// Persists the clear fence in the durable SecureStore marker, falling back to
// a separate encrypted-KV scope when the keychain refuses the write. The
// fence scope survives the store's `clearScope(storageKey)`, so a failed scope
// clear cannot delete the record that proves it failed.
export function writeClearFence(
  kv: RecentPrsKv | null,
  store: PrReviewFenceStore
): Promise<boolean> {
  return chainSave(store.clearFenceChainKey, async () => {
    if (await writePendingClearMarker(store.clearPendingMarkerKey)) {
      return true;
    }
    if (!kv) {
      return false;
    }
    try {
      await kv.setItem(store.clearFenceScope, store.clearFenceKey, '1');
      return true;
    } catch {
      return false;
    }
  });
}

export type ClearFenceStatus = 'present' | 'absent' | 'unreadable';

export async function readClearFence(
  kv: RecentPrsKv | null,
  store: PrReviewFenceStore
): Promise<ClearFenceStatus> {
  const durable = await readPendingClearMarker(store.clearPendingMarkerKey);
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
    const fallback = await kv.getItem(store.clearFenceScope, store.clearFenceKey);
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
export function clearClearFence(
  kv: RecentPrsKv | null,
  store: PrReviewFenceStore,
  isStale: () => boolean = () => false
): Promise<boolean> {
  return chainSave(store.clearFenceChainKey, async () => {
    if (isStale()) {
      return false;
    }
    const durable = await readPendingClearMarker(store.clearPendingMarkerKey);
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
      fencePresent = (await kv.getItem(store.clearFenceScope, store.clearFenceKey)) !== null;
    } catch {
      return false;
    }
    if (isStale()) {
      return false;
    }
    let durableCleared = true;
    if (durable.value !== null) {
      durableCleared = await deletePendingClearMarker(store.clearPendingMarkerKey);
    }
    if (isStale()) {
      return false;
    }
    if (!fencePresent) {
      return durableCleared;
    }
    try {
      await kv.clearScope(store.clearFenceScope);
      return durableCleared;
    } catch {
      return false;
    }
  });
}

export type ClearedScopeStatus = 'empty' | 'non-empty' | 'unreadable';

// Proves whether a fence-protected clear actually landed: no entry survived in
// the store's inspected KV scopes and no legacy blob survived in SecureStore.
// Without KV the scopes cannot be inspected, and any read failure cannot prove
// the previous account's data is gone; both report `unreadable` so callers fail
// closed transiently instead of latching or removing the fence.
export async function clearedScopeStatus(
  kv: RecentPrsKv | null,
  store: PrReviewFenceStore
): Promise<ClearedScopeStatus> {
  if (!kv) {
    return 'unreadable';
  }
  try {
    for (const scope of store.inspectedScopes) {
      // eslint-disable-next-line no-await-in-loop -- inspect each scope in order and stop at the first survivor
      const entries = await kv.listEntries(scope);
      if (entries.length > 0) {
        return 'non-empty';
      }
    }
  } catch {
    return 'unreadable';
  }
  const legacy = await readStoredValueForUpdate(store.storageKey);
  if (legacy.status === 'unreadable') {
    return 'unreadable';
  }
  return legacy.value === null || legacy.value.length === 0 ? 'empty' : 'non-empty';
}
