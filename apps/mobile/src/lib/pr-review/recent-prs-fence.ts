import {
  deletePendingClearMarker,
  readPendingClearMarker,
  readStoredValueForUpdate,
  writePendingClearMarker,
} from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';
import { PR_REVIEW_RECENTS_KEY } from '@/lib/storage-keys';

import {
  CLEAR_FENCE_CHAIN_KEY,
  CLEAR_FENCE_KEY,
  CLEAR_FENCE_SCOPE,
  CLEAR_PENDING_MARKER_KEY,
  DURABLE_LEGACY_MIGRATION_MARKER_KEY,
  LEGACY_MIGRATION_MARKER_KEY,
  LEGACY_MIGRATION_SCOPE,
} from './recent-prs-model';

/** The encrypted-KV calls this module uses, kept structural so the lazy import
 * never pulls the native SQLCipher chain into this module's types. */
export type RecentPrsKv = {
  getItem: (scope: string, k: string) => Promise<string | null>;
  setItem: (scope: string, k: string, v: string) => Promise<void>;
  clearScope: (scope: string) => Promise<void>;
  listEntries: (scope: string) => Promise<{ k: string; updatedAt: number }[]>;
};

export async function readLegacyMigrationMarker(
  kv: RecentPrsKv
): Promise<'present' | 'absent' | 'unreadable'> {
  const durable = await readPendingClearMarker(DURABLE_LEGACY_MIGRATION_MARKER_KEY);
  if (durable.status === 'unreadable') {
    // A marker that cannot be read cannot prove the legacy blob was already
    // consumed; fail closed instead of replaying it over newer state.
    return 'unreadable';
  }
  if (durable.value !== null) {
    return 'present';
  }
  try {
    return (await kv.getItem(LEGACY_MIGRATION_SCOPE, LEGACY_MIGRATION_MARKER_KEY)) !== null
      ? 'present'
      : 'absent';
  } catch {
    return 'unreadable';
  }
}

export async function markLegacyMigration(kv: RecentPrsKv | null): Promise<boolean> {
  if (await writePendingClearMarker(DURABLE_LEGACY_MIGRATION_MARKER_KEY)) {
    return true;
  }
  if (!kv) {
    return false;
  }
  try {
    await kv.setItem(LEGACY_MIGRATION_SCOPE, LEGACY_MIGRATION_MARKER_KEY, '1');
    return true;
  } catch {
    return false;
  }
}

// Persists the clear fence in the durable SecureStore marker, falling back to
// a separate encrypted-KV scope when the keychain refuses the write. The
// fence scope survives `clearScope(PR_REVIEW_RECENTS_KEY)`, so a failed scope
// clear cannot delete the record that proves it failed.
export function writeClearFence(kv: RecentPrsKv | null): Promise<boolean> {
  return chainSave(CLEAR_FENCE_CHAIN_KEY, async () => {
    if (await writePendingClearMarker(CLEAR_PENDING_MARKER_KEY)) {
      return true;
    }
    if (!kv) {
      return false;
    }
    try {
      await kv.setItem(CLEAR_FENCE_SCOPE, CLEAR_FENCE_KEY, '1');
      return true;
    } catch {
      return false;
    }
  });
}

type ClearFenceStatus = 'present' | 'absent' | 'unreadable';

export async function readClearFence(kv: RecentPrsKv | null): Promise<ClearFenceStatus> {
  const durable = await readPendingClearMarker(CLEAR_PENDING_MARKER_KEY);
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
    const fallback = await kv.getItem(CLEAR_FENCE_SCOPE, CLEAR_FENCE_KEY);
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
  isStale: () => boolean = () => false
): Promise<boolean> {
  return chainSave(CLEAR_FENCE_CHAIN_KEY, async () => {
    if (isStale()) {
      return false;
    }
    const durable = await readPendingClearMarker(CLEAR_PENDING_MARKER_KEY);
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
      fencePresent = (await kv.getItem(CLEAR_FENCE_SCOPE, CLEAR_FENCE_KEY)) !== null;
    } catch {
      return false;
    }
    if (isStale()) {
      return false;
    }
    let durableCleared = true;
    if (durable.value !== null) {
      durableCleared = await deletePendingClearMarker(CLEAR_PENDING_MARKER_KEY);
    }
    if (isStale()) {
      return false;
    }
    if (!fencePresent) {
      return durableCleared;
    }
    try {
      await kv.clearScope(CLEAR_FENCE_SCOPE);
      return durableCleared;
    } catch {
      return false;
    }
  });
}

export type ClearedScopeStatus = 'empty' | 'non-empty' | 'unreadable';

// Proves whether a fence-protected clear actually landed: no recents entry
// survived in the KV scope and no legacy blob survived in SecureStore. Without
// KV the scope cannot be inspected, and any read failure cannot prove the
// previous account's data is gone; both report `unreadable` so callers fail
// closed transiently instead of latching or removing the fence.
export async function clearedScopeStatus(kv: RecentPrsKv | null): Promise<ClearedScopeStatus> {
  if (!kv) {
    return 'unreadable';
  }
  try {
    const entries = await kv.listEntries(PR_REVIEW_RECENTS_KEY);
    if (entries.length > 0) {
      return 'non-empty';
    }
  } catch {
    return 'unreadable';
  }
  const legacy = await readStoredValueForUpdate(PR_REVIEW_RECENTS_KEY);
  if (legacy.status === 'unreadable') {
    return 'unreadable';
  }
  return legacy.value === null || legacy.value.length === 0 ? 'empty' : 'non-empty';
}
