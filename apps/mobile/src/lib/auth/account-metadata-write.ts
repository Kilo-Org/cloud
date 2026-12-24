import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { LOCK_READABLE_METADATA_KEYS } from '@/lib/auth/secure-store-gated';
import {
  deleteStoredValue,
  deleteStoredValueWithRetry,
  widgetStoreOptions,
  writeStoredValue,
} from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';

/**
 * The account metadata written with the widget store's
 * `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` class, so a push or background refresh
 * can resolve its scope with the screen locked: the two ids the glanceable
 * fences compare (`lib/glanceable/scope`). Every other key here keeps
 * expo-secure-store's default class.
 */
const lockReadableKeys: ReadonlySet<string> = new Set(LOCK_READABLE_METADATA_KEYS);

/**
 * Epoch-fenced, per-key serialized SecureStore write for account-scoped
 * metadata. The epoch is captured when the write is scheduled, so a write
 * queued behind an in-flight save for the same key skips entirely when a
 * sign-out (or sign-in) bumps the epoch before it runs. Resolves whether the
 * write actually ran (false when the epoch moved before it started); a
 * `beforeWrite` hook runs in the same slot after that check and immediately
 * before the underlying write.
 */
export function writeAccountMetadata(
  key: string,
  write: () => Promise<void>,
  beforeWrite?: () => void
): Promise<boolean> {
  const epoch = currentAuthEpoch();
  return chainSave(key, async () => {
    if (!isCurrentAuthEpoch(epoch)) {
      return false;
    }
    beforeWrite?.();
    await write();
    return true;
  });
}

/** Epoch-fenced, per-key serialized write of one string value. A failed write
 *  is reported at warning level with the stable write fingerprint and still
 *  rejects, so a preference write can surface its own recoverable state.
 *  Resolves whether the write actually ran. */
export function setAccountMetadata(
  key: string,
  value: string,
  beforeWrite?: () => void
): Promise<boolean> {
  return writeAccountMetadata(
    key,
    async () => {
      await writeStoredValue(
        key,
        value,
        lockReadableKeys.has(key) ? widgetStoreOptions() : undefined
      );
    },
    beforeWrite
  );
}

/**
 * Per-key serialized SecureStore delete with NO epoch fence: deletes must
 * always run, and FIFO per key guarantees a delete lands after any in-flight
 * write to the same key. A queued-but-unstarted write skips via its epoch
 * check, so a stale write can never outlive the delete.
 */
export async function deleteAccountMetadata(key: string): Promise<void> {
  await chainSave(key, async () => {
    await deleteStoredValue(key);
  });
}

/**
 * The preference store's sign-out clear: a delete that must converge on disk,
 * so a transient keychain refusal does not pin the removed value on the device
 * until the next launch. Every attempt runs inside one chain slot, so a write
 * queued after this delete still lands after the last attempt: a retried delete
 * can never remove a value written after it.
 */
export async function deleteAccountMetadataWithRetry(key: string): Promise<void> {
  await chainSave(key, async () => {
    await deleteStoredValueWithRetry(key);
  });
}
