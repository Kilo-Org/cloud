import * as SecureStore from '@/lib/auth/secure-store';
import { deleteAccountMetadata, setAccountMetadata } from '@/lib/auth/account-metadata-write';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { awaitSaveChain, chainSave } from '@/lib/hooks/save-chain';
import {
  decodeOrganizationSelection,
  PERSONAL_ORGANIZATION_SELECTION_MARKER,
  type StoredOrganizationSelection,
} from '@/lib/organization-selection-value';
import { ORGANIZATION_PERSONAL_STORAGE_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

export type { StoredOrganizationSelection } from '@/lib/organization-selection-value';

/**
 * The one owner of the organization-selection key. The whole tri-state lives
 * in `ORGANIZATION_STORAGE_KEY` (organization id, Personal sentinel, or absent
 * for unset), so a transition is one atomic set or delete. Writes and clears
 * share one queue slot; a read waits for scheduled writes without occupying the
 * slot, and retries if a write is scheduled while it reads.
 */
const SELECTION_QUEUE_KEY = 'organization-selection';

/**
 * Incremented whenever a queued write/clear starts mutating the stored
 * selection, so an unqueued read can detect a write that ran between its key
 * reads.
 */
let selectionWriteVersion = 0;

/** True while a sign-out or account switch owns the stored account state. */
function selectionWritesFenced(): boolean {
  return isSignOutActive();
}

/**
 * Reads the canonical key, falling back to the legacy Personal marker only when
 * the canonical key is absent.
 */
export async function readOrganizationSelection(): Promise<StoredOrganizationSelection> {
  // Wait for writes/clears already scheduled, but do not occupy the queue:
  // a slow or failed read must not block later writes or reads. A write
  // scheduled while the read is in flight bumps the version; retry so the
  // selection is never observed half written.
  const version = selectionWriteVersion;
  await awaitSaveChain(SELECTION_QUEUE_KEY);
  if (selectionWriteVersion !== version) {
    return readOrganizationSelection();
  }
  const stored = await SecureStore.getItemAsync(ORGANIZATION_STORAGE_KEY);
  if (selectionWriteVersion !== version) {
    return readOrganizationSelection();
  }
  const legacyMarker =
    stored === null ? await SecureStore.getItemAsync(ORGANIZATION_PERSONAL_STORAGE_KEY) : null;
  if (selectionWriteVersion !== version) {
    return readOrganizationSelection();
  }
  return decodeOrganizationSelection(stored, legacyMarker);
}

/**
 * Writes the single canonical key, then removes the legacy marker. The
 * canonical transition is atomic; the legacy cleanup is skipped when the
 * selection is superseded or fenced because the next write or clear also owns
 * that cleanup.
 */
export function writeOrganizationSelection(
  organizationId: string | null,
  isCurrent: () => boolean
): Promise<void> {
  // A sign-out/account switch clears the selection while its teardown flag is
  // set; a save scheduled during that window belongs to the prior account and
  // must not repopulate the key after the clear.
  if (selectionWritesFenced()) {
    return Promise.resolve();
  }
  return chainSave(SELECTION_QUEUE_KEY, async () => {
    if (selectionWritesFenced() || !isCurrent()) {
      return;
    }
    selectionWriteVersion += 1;
    await setAccountMetadata(
      ORGANIZATION_STORAGE_KEY,
      organizationId ?? PERSONAL_ORGANIZATION_SELECTION_MARKER
    );
    if (selectionWritesFenced() || !isCurrent()) {
      return;
    }
    await deleteAccountMetadata(ORGANIZATION_PERSONAL_STORAGE_KEY);
  });
}

/** Deletes both keys and rethrows the first failure after both are attempted. */
export function clearOrganizationSelection(): Promise<void> {
  return chainSave(SELECTION_QUEUE_KEY, async () => {
    selectionWriteVersion += 1;
    const results = await Promise.allSettled([
      deleteAccountMetadata(ORGANIZATION_STORAGE_KEY),
      deleteAccountMetadata(ORGANIZATION_PERSONAL_STORAGE_KEY),
    ]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') {
      throw failed.reason;
    }
  });
}
