import * as SecureStore from '@/lib/auth/secure-store';
import { deleteAccountMetadata, setAccountMetadata } from '@/lib/auth/account-metadata-write';
import { isSignOutTeardownActive } from '@/lib/auth/auth-transition-state';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { awaitSaveChain, chainSave } from '@/lib/hooks/save-chain';
import { ORGANIZATION_PERSONAL_STORAGE_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

/**
 * The one owner of the organization-selection key pair. Writes and clears
 * share one queue slot so a restore never observes half a pair; a read waits
 * for scheduled writes without occupying the slot, and retries if a write is
 * scheduled while it reads.
 */
const PERSONAL_MARKER = 'personal';
const SELECTION_QUEUE_KEY = 'organization-selection';

/**
 * Incremented whenever a queued write/clear starts mutating the pair, so an
 * unqueued read can detect a write that ran between its two key reads.
 */
let selectionWriteVersion = 0;

/** True while a sign-out or account switch owns the stored account state. */
function selectionWritesFenced(): boolean {
  return isSignOutActive() || isSignOutTeardownActive();
}

export type StoredOrganizationSelection =
  | { readonly kind: 'organization'; readonly organizationId: string }
  | { readonly kind: 'personal' }
  | { readonly kind: 'unset' };

/** A stored organization stands alone; the marker is read only when its key is null. */
export async function readOrganizationSelection(): Promise<StoredOrganizationSelection> {
  // Wait for writes/clears already scheduled, but do not occupy the queue:
  // a slow or failed read must not block later writes or reads. A write
  // scheduled while the read is in flight bumps the version; retry so the
  // pair is never observed half written.
  const version = selectionWriteVersion;
  await awaitSaveChain(SELECTION_QUEUE_KEY);
  if (selectionWriteVersion !== version) {
    return readOrganizationSelection();
  }
  const stored = await SecureStore.getItemAsync(ORGANIZATION_STORAGE_KEY);
  if (selectionWriteVersion !== version) {
    return readOrganizationSelection();
  }
  const marker =
    stored === null ? await SecureStore.getItemAsync(ORGANIZATION_PERSONAL_STORAGE_KEY) : null;
  if (selectionWriteVersion !== version) {
    return readOrganizationSelection();
  }
  if (stored) {
    return { kind: 'organization', organizationId: stored };
  }
  return marker === PERSONAL_MARKER ? { kind: 'personal' } : { kind: 'unset' };
}

/** Writes the pair in order, stopping between keys when the selection is superseded. */
export function writeOrganizationSelection(
  organizationId: string | null,
  isCurrent: () => boolean
): Promise<void> {
  // A sign-out/account switch clears the pair while its teardown flag is set;
  // a save scheduled during that window belongs to the prior account and must
  // not repopulate the keys after the clear.
  if (selectionWritesFenced()) {
    return Promise.resolve();
  }
  return chainSave(SELECTION_QUEUE_KEY, async () => {
    if (selectionWritesFenced() || !isCurrent()) {
      return;
    }
    selectionWriteVersion += 1;
    await (organizationId
      ? setAccountMetadata(ORGANIZATION_STORAGE_KEY, organizationId)
      : deleteAccountMetadata(ORGANIZATION_STORAGE_KEY));
    if (selectionWritesFenced() || !isCurrent()) {
      return;
    }
    await (organizationId
      ? deleteAccountMetadata(ORGANIZATION_PERSONAL_STORAGE_KEY)
      : setAccountMetadata(ORGANIZATION_PERSONAL_STORAGE_KEY, PERSONAL_MARKER));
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
