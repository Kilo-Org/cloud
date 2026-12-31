import {
  deletePendingClearMarker,
  readPendingClearMarker,
  writePendingClearMarker,
} from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';

/** The encrypted-KV calls the account-boundary helpers use, kept structural
 * so callers never pull the native SQLCipher chain into their module types. */
export type PrReviewStoreKv = {
  getItem: (scope: string, k: string) => Promise<string | null>;
  setItem: (scope: string, k: string, v: string) => Promise<void>;
  clearScope: (scope: string) => Promise<void>;
  listEntries: (scope: string) => Promise<{ k: string; updatedAt: number }[]>;
};

export type DurableMarkerStatus = 'present' | 'absent' | 'unreadable';

export type DurableMarkerSlot = {
  durableKey: string;
  scope: string;
  key: string;
};

export type DurableFenceSlot = DurableMarkerSlot & { chainKey: string };

export async function readDurableMarker(
  slot: DurableMarkerSlot,
  kv: PrReviewStoreKv | null
): Promise<DurableMarkerStatus> {
  const durable = await readPendingClearMarker(slot.durableKey);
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
    return (await kv.getItem(slot.scope, slot.key)) !== null ? 'present' : 'absent';
  } catch {
    return 'unreadable';
  }
}

export async function writeDurableMarker(
  slot: DurableMarkerSlot,
  kv: PrReviewStoreKv | null
): Promise<boolean> {
  if (await writePendingClearMarker(slot.durableKey)) {
    return true;
  }
  if (!kv) {
    return false;
  }
  try {
    await kv.setItem(slot.scope, slot.key, '1');
    return true;
  } catch {
    return false;
  }
}

// Persists the clear fence in the durable SecureStore marker, falling back to a
// separate encrypted-KV scope when the keychain refuses the write. The fence
// scope survives clearing the data scopes, so a failed scope clear cannot
// delete the record that proves it failed.
export function writeDurableFence(
  slot: DurableFenceSlot,
  kv: PrReviewStoreKv | null
): Promise<boolean> {
  return chainSave(slot.chainKey, () => writeDurableMarker(slot, kv));
}

// Removes both fence stores and reports whether both removals landed. A clear
// that successfully deleted its data but could not remove the fence leaves the
// marker for the next launch's reconciliation instead of failing the clear.
// Runs on the fence queue so a clear's new fence write and a read-side removal
// are ordered; when `isStale` reports a later clear started, the removal aborts
// so stale reconciliation never removes a newer clear's fence.
export function clearDurableFence(
  slot: DurableFenceSlot,
  kv: PrReviewStoreKv | null,
  isStale: () => boolean = () => false
): Promise<boolean> {
  return chainSave(slot.chainKey, async () => {
    if (isStale()) {
      return false;
    }
    const durable = await readPendingClearMarker(slot.durableKey);
    if (isStale()) {
      return false;
    }
    if (durable.status === 'unreadable') {
      return false;
    }
    if (!kv) {
      // Without KV we cannot inspect or clear the fallback fence. A durable
      // fence that survived a failed KV clear still guards data we cannot
      // verify, so leave it for a launch where encrypted KV loads.
      return durable.value === null;
    }
    let fencePresent = false;
    try {
      fencePresent = (await kv.getItem(slot.scope, slot.key)) !== null;
    } catch {
      return false;
    }
    if (isStale()) {
      return false;
    }
    let durableCleared = true;
    if (durable.value !== null) {
      durableCleared = await deletePendingClearMarker(slot.durableKey);
    }
    if (isStale()) {
      return false;
    }
    if (!fencePresent) {
      return durableCleared;
    }
    try {
      await kv.clearScope(slot.scope);
      return durableCleared;
    } catch {
      return false;
    }
  });
}
