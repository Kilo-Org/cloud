import { PENDING_CLEAR_REGISTRY_KEY } from '@/lib/storage-keys';

const PENDING_CLEAR_PREFIX = 'pending-clear-';

/**
 * Whether a SecureStore key belongs to pending-clear bookkeeping rather than a
 * user-facing preference. Test doubles that return one canned value for every
 * key use this so the registry and legacy marker reads stay well-formed.
 */
export function isPendingClearStorageKey(key: string): boolean {
  return key.startsWith(PENDING_CLEAR_PREFIX);
}

/**
 * A well-formed bookkeeping value for a pending-clear storage key: a migrated
 * empty registry that has already checked each `migratedKeys` legacy marker,
 * and an absent legacy marker for every other key.
 */
export function pendingClearStorageValue(
  key: string,
  migratedKeys: readonly string[]
): string | null {
  return key === PENDING_CLEAR_REGISTRY_KEY
    ? JSON.stringify({ v: 2, keys: [], legacyChecked: [...migratedKeys].sort() })
    : null;
}
