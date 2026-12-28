import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { LOCK_READABLE_METADATA_KEYS } from '@/lib/auth/secure-store-gated';
import {
  deleteStoredValue,
  deleteStoredValueWithRetry,
  widgetStoreOptions,
  writeStoredValue,
} from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';
import { LIVE_ACTIVITY_KEY } from '@/lib/storage-keys';

/**
 * The metadata and device preference written with the widget store's
 * `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` class, so a push or background refresh
 * can read them with the screen locked: the two ids the glanceable fences
 * compare (`lib/glanceable/scope`) and the Live Activity switch a background
 * press checks. Every other key here keeps expo-secure-store's default class.
 */
const lockReadableKeys: ReadonlySet<string> = new Set([
  ...LOCK_READABLE_METADATA_KEYS,
  LIVE_ACTIVITY_KEY,
]);

/**
 * Epoch-fenced, per-key serialized SecureStore write for account-scoped
 * metadata. The epoch is captured when the write is scheduled, so a write
 * queued behind an in-flight save for the same key skips entirely when a
 * sign-out (or sign-in) bumps the epoch before it runs.
 */
export async function writeAccountMetadata(key: string, write: () => Promise<void>): Promise<void> {
  const epoch = currentAuthEpoch();
  await chainSave(key, async () => {
    if (!isCurrentAuthEpoch(epoch)) {
      return;
    }
    await write();
  });
}

/** Epoch-fenced, per-key serialized write of one string value. A failed write
 *  is reported at warning level with the stable write fingerprint and still
 *  rejects, so a preference write can surface its own recoverable state. The
 *  optional callback runs in the same chain slot as the write, after it lands. */
export async function setAccountMetadata(
  key: string,
  value: string,
  afterWrite?: () => Promise<void>
): Promise<void> {
  await writeAccountMetadata(key, async () => {
    await writeStoredValue(
      key,
      value,
      lockReadableKeys.has(key) ? widgetStoreOptions() : undefined
    );
    await afterWrite?.();
  });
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
 * can never remove a value written after it. `shouldDelete` runs inside the
 * chain slot before the attempts start, so a write or clear queued ahead of it
 * can supersede this deletion.
 */
export function deleteAccountMetadataWithRetry(
  key: string,
  afterAttempt?: (landed: boolean) => Promise<void>,
  shouldDelete?: () => boolean
): Promise<'landed' | 'skipped'> {
  return chainSave(key, async (): Promise<'landed' | 'skipped'> => {
    if (shouldDelete !== undefined && !shouldDelete()) {
      return 'skipped';
    }
    try {
      await deleteStoredValueWithRetry(key);
    } catch (error) {
      await afterAttempt?.(false);
      throw error;
    }
    await afterAttempt?.(true);
    return 'landed';
  });
}
