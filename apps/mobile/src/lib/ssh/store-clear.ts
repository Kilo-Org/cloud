import {
  deleteStoredValue,
  readStoredValue,
  writeStoredValue,
} from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';
import { SSH_STORE_CLEAR_PENDING_KEY } from '@/lib/storage-keys';

import {
  clearSshTables,
  isSshStoreClearComplete,
  isSshStoreClearPending,
  markSshStoreClearComplete,
  pendingSshStoreClearGeneration,
  resetSshStoreClearGenerationsForTests,
  type SshDatabase,
} from './database';

const CLEAR_PENDING_VALUE = 'pending';

// Set once this runtime has either observed no durable marker or finished
// clearing the rows a marker represented. A later boundary in the same
// runtime arms the in-memory pending flag synchronously, so it never needs a
// second keychain read to be honoured.
let durableMarkerChecked = false;

/**
 * Writes the durable pending marker for a boundary generation unless the wipe
 * already completed. Serialized with every other marker operation so a write
 * that starts late can never outlive a completed clear.
 */
export function persistSshStoreClearPending(generation: number): Promise<void> {
  return chainSave(SSH_STORE_CLEAR_PENDING_KEY, async () => {
    if (isSshStoreClearComplete(generation)) {
      return;
    }
    await writeStoredValue(SSH_STORE_CLEAR_PENDING_KEY, CLEAR_PENDING_VALUE);
  });
}

/**
 * Clears every persisted SSH row for a boundary generation, then removes the
 * durable marker. A failed delete leaves the generation pending so the next
 * open retries instead of handing out the store.
 */
export function clearPersistedSshRows(db: SshDatabase, generation: number): Promise<void> {
  return chainSave(SSH_STORE_CLEAR_PENDING_KEY, async () => {
    if (isSshStoreClearComplete(generation)) {
      return;
    }
    const through = Math.max(generation, pendingSshStoreClearGeneration());
    clearSshTables(db);
    await deleteStoredValue(SSH_STORE_CLEAR_PENDING_KEY);
    markSshStoreClearComplete(through);
    durableMarkerChecked = true;
  });
}

/**
 * Finishes a wipe left pending by this runtime or an earlier one before a
 * database handle is handed out. A failed keychain read or delete rejects the
 * open instead of returning uncleared rows.
 */
export async function flushPendingSshStoreClear(db: SshDatabase): Promise<void> {
  if (durableMarkerChecked && !isSshStoreClearPending()) {
    return;
  }
  await chainSave(SSH_STORE_CLEAR_PENDING_KEY, async () => {
    if (durableMarkerChecked && !isSshStoreClearPending()) {
      return;
    }
    const durablePending = durableMarkerChecked
      ? false
      : (await readStoredValue(SSH_STORE_CLEAR_PENDING_KEY)) !== null;
    if (!durablePending && !isSshStoreClearPending()) {
      durableMarkerChecked = true;
      return;
    }
    const generation = pendingSshStoreClearGeneration();
    clearSshTables(db);
    await deleteStoredValue(SSH_STORE_CLEAR_PENDING_KEY);
    markSshStoreClearComplete(generation);
    durableMarkerChecked = true;
  });
}

/**
 * Confirms that a boundary generation is either cleared or durably recorded
 * as pending, so an account switch only proceeds once the marker can survive
 * a process restart.
 */
export function confirmSshStoreClearDurable(generation: number): Promise<void> {
  return persistSshStoreClearPending(generation);
}

/** Restores the clear marker state to its process-start values. */
export function _resetSshStoreClearStateForTests(): void {
  durableMarkerChecked = false;
  resetSshStoreClearGenerationsForTests();
}
