import * as SecureStore from '@/lib/auth/secure-store';
import { deleteAccountMetadata, setAccountMetadata } from '@/lib/auth/account-metadata-write';
import { awaitSaveChain, chainSave } from '@/lib/hooks/save-chain';
import { ORGANIZATION_PERSONAL_STORAGE_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

/**
 * The one owner of the organization-selection key pair. All reads, writes,
 * and clears share one queue slot so a restore never observes half a pair.
 */
const PERSONAL_MARKER = 'personal';
const SELECTION_QUEUE_KEY = 'organization-selection';

export type StoredOrganizationSelection =
  | { readonly kind: 'organization'; readonly organizationId: string }
  | { readonly kind: 'personal' }
  | { readonly kind: 'unset' };

/** A stored organization stands alone; the marker is read only when its key is null. */
export async function readOrganizationSelection(): Promise<StoredOrganizationSelection> {
  // Wait for writes/clears already scheduled, but do not occupy the queue:
  // a slow or failed read must not block later writes or reads.
  await awaitSaveChain(SELECTION_QUEUE_KEY);
  const stored = await SecureStore.getItemAsync(ORGANIZATION_STORAGE_KEY);
  const marker =
    stored === null ? await SecureStore.getItemAsync(ORGANIZATION_PERSONAL_STORAGE_KEY) : null;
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
  return chainSave(SELECTION_QUEUE_KEY, async () => {
    if (!isCurrent()) {
      return;
    }
    await (organizationId
      ? setAccountMetadata(ORGANIZATION_STORAGE_KEY, organizationId)
      : deleteAccountMetadata(ORGANIZATION_STORAGE_KEY));
    if (!isCurrent()) {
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
