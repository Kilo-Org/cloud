import * as SecureStore from '@/lib/auth/secure-store';
import { deleteAccountMetadata, setAccountMetadata } from '@/lib/auth/account-metadata-write';
import {
  type GatedReadStore,
  readGatedValueForUpdate,
  widgetStoreClassApplied,
} from '@/lib/auth/secure-store-gated';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { isProtectedDataAvailable } from '@/lib/protected-data';
import { awaitSaveChain, chainSave, hasInFlightSave } from '@/lib/hooks/save-chain';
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
 * Runs a selection read with the shared write synchronization: wait for
 * writes/clears already scheduled without occupying the queue, and retry when
 * a write starts or lands while the read is in flight. A slow or failed read
 * must not block later writes or reads.
 */
const STALE_SELECTION_READ = new Error('stale selection read');

async function readSyncedSelection<T>(read: (isStale: () => boolean) => Promise<T>): Promise<T> {
  const version = selectionWriteVersion;
  const isStale = (): boolean => selectionWriteVersion !== version;
  if (hasInFlightSave(SELECTION_QUEUE_KEY)) {
    await awaitSaveChain(SELECTION_QUEUE_KEY);
    if (isStale()) {
      return readSyncedSelection(read);
    }
  }
  try {
    const result = await read(isStale);
    if (isStale()) {
      return await readSyncedSelection(read);
    }
    return result;
  } catch (error) {
    if (error === STALE_SELECTION_READ) {
      return readSyncedSelection(read);
    }
    throw error;
  }
}

/**
 * Reads the canonical key, falling back to the legacy Personal marker only when
 * the canonical key is absent.
 */
export function readOrganizationSelection(): Promise<StoredOrganizationSelection> {
  return readSyncedSelection(async isStale => {
    const stored = await SecureStore.getItemAsync(ORGANIZATION_STORAGE_KEY);
    if (isStale()) {
      throw STALE_SELECTION_READ;
    }
    const legacyMarker =
      stored === null ? await SecureStore.getItemAsync(ORGANIZATION_PERSONAL_STORAGE_KEY) : null;
    return decodeOrganizationSelection(stored, legacyMarker);
  });
}

/**
 * Outcome of a gated selection read: the decoded selection, or a keychain that
 * could not answer.
 */
export type GatedOrganizationSelectionRead =
  | { readonly status: 'value'; readonly selection: StoredOrganizationSelection }
  | { readonly status: 'unreadable' };

/**
 * Reads the canonical selection through a lock-accessible gated store, keeping
 * the class-marker proof of absence and the unreadable-versus-absent
 * distinction while sharing the selection write synchronization. The legacy
 * Personal marker is only consulted while the device is unlocked: it was
 * written under the default class, so a locked device cannot prove it, and its
 * only possible meaning (Personal) is already the scope callers derive from an
 * absent canonical value. A readable legacy marker still decodes identically
 * to the canonical Personal sentinel for older installs.
 */
export function readGatedOrganizationSelection(
  resolveStore: () => GatedReadStore,
  classApplied?: () => Promise<boolean>
): Promise<GatedOrganizationSelectionRead> {
  let markerCheck: Promise<boolean> | undefined = undefined;
  const checkClass = (): Promise<boolean> => {
    markerCheck ??= (classApplied ?? (() => widgetStoreClassApplied(resolveStore)))();
    return markerCheck;
  };
  return readSyncedSelection(async isStale => {
    const canonical = await readGatedValueForUpdate(
      resolveStore,
      ORGANIZATION_STORAGE_KEY,
      checkClass
    );
    if (canonical.status === 'unreadable') {
      return { status: 'unreadable' };
    }
    if (isStale()) {
      throw STALE_SELECTION_READ;
    }
    let legacyMarker: string | null = null;
    if (canonical.value === null && isProtectedDataAvailable()) {
      const legacy = await readGatedValueForUpdate(
        resolveStore,
        ORGANIZATION_PERSONAL_STORAGE_KEY,
        checkClass
      );
      if (legacy.status === 'value') {
        legacyMarker = legacy.value;
      }
      if (isStale()) {
        throw STALE_SELECTION_READ;
      }
    }
    return {
      status: 'value',
      selection: decodeOrganizationSelection(canonical.value, legacyMarker),
    };
  });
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
