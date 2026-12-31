const PENDING_CLEAR_PREFIX = 'pending-clear-';

/**
 * Whether a SecureStore key belongs to pending-clear bookkeeping rather than a
 * user-facing preference. Test doubles that return one canned value for every
 * key use this so the registry and legacy marker reads stay well-formed.
 */
export function isPendingClearStorageKey(key: string): boolean {
  return key.startsWith(PENDING_CLEAR_PREFIX);
}
