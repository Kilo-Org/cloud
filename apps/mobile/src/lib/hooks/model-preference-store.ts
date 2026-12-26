import {
  contextKey,
  type ModelPreferenceEntry,
  type ModelPreferenceSelection,
  parseStoredModelPreferenceRecord,
  serializeStoredModelPreferenceRecord,
  type StoredModelPreference,
  type StoredModelPreferenceRecord,
  type StoredModelPreferenceRecordEntry,
  toPublicModelPreferenceEntry,
  toPublicStoredModelPreference,
} from '@/lib/hooks/agent-model-preference';
import { createSecureStorePreference } from '@/lib/hooks/secure-store-preference';
import { AGENT_MODEL_PREFERENCE_KEY } from '@/lib/storage-keys';

const store = createSecureStorePreference<StoredModelPreferenceRecord>({
  key: AGENT_MODEL_PREFERENCE_KEY,
  defaultValue: {},
  parse: parseStoredModelPreferenceRecord,
  serialize: serializeStoredModelPreferenceRecord,
  // A write before the initial disk read settles carries only the one context
  // it set; merging the persisted map back in keeps every other context's
  // default instead of replacing the whole map with the empty default.
  mergeOnLoad: (disk, pending) => ({ ...disk, ...pending }),
});

const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) {
    listener();
  }
};

// The store's own notifications cover disk loads and landed writes; the local
// write helpers below notify synchronously so a settings write is visible to
// the mounted hook before the SecureStore write lands.
store.subscribe(notify);

export function subscribeToModelPreferenceStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// Tracks the pending selection each context has already tried to sync. A
// failed attempt leaves the durable pending marker in place but does not loop
// from re-renders or a remount; a new local write resets the attempt, and a
// server confirmation clears it.
const pendingSyncAttempts = new Map<string, string>();

let cachedRequested: StoredModelPreferenceRecord | undefined = undefined;
let cachedPublic: StoredModelPreference = {};

function currentRecord(): StoredModelPreferenceRecord {
  const requested = store.getRequested();
  if (requested !== cachedRequested) {
    cachedRequested = requested;
    cachedPublic = toPublicStoredModelPreference(requested);
  }
  return requested;
}

/** The durable/requested record including each entry's pending-sync marker. */
export function getStoredModelPreferenceRecordSnapshot(): StoredModelPreferenceRecord {
  return currentRecord();
}

/** The public, marker-stripped map for existing React readers. */
export function getPublicStoredModelPreferenceSnapshot(): StoredModelPreference {
  currentRecord();
  return cachedPublic;
}

export function getHasLoadedStoredModelPreferenceSnapshot(): boolean {
  return store.getHasLoaded();
}

export function clearAgentModelPreference(): void {
  pendingSyncAttempts.clear();
  store.clear();
  notify();
}

/** The persisted model/variant for one organization context, marker stripped. */
export function getStoredModelPreference(
  organizationId?: string
): ModelPreferenceEntry | undefined {
  const entry = currentRecord()[contextKey(organizationId)];
  return entry ? toPublicModelPreferenceEntry(entry) : undefined;
}

/** The stored record entry, including whether it still needs a server save. */
export function getStoredModelPreferenceRecord(
  organizationId?: string
): StoredModelPreferenceRecordEntry | undefined {
  return currentRecord()[contextKey(organizationId)];
}

function pendingSelectionFingerprint(entry: ModelPreferenceEntry): string {
  return `${entry.model}\u0000${entry.variant}`;
}

export function wasPendingModelPreferenceSyncAttempted(
  organizationId: string | undefined,
  entry: ModelPreferenceEntry
): boolean {
  return pendingSyncAttempts.get(contextKey(organizationId)) === pendingSelectionFingerprint(entry);
}

export function markPendingModelPreferenceSyncAttempted(
  organizationId: string | undefined,
  entry: ModelPreferenceEntry
): void {
  pendingSyncAttempts.set(contextKey(organizationId), pendingSelectionFingerprint(entry));
}

function resetPendingModelPreferenceSyncAttempt(organizationId?: string): void {
  pendingSyncAttempts.delete(contextKey(organizationId));
}

function sameRecordEntry(
  left: StoredModelPreferenceRecordEntry | undefined,
  right: StoredModelPreferenceRecordEntry
): boolean {
  return (
    left !== undefined &&
    left.model === right.model &&
    left.variant === right.variant &&
    (left.pendingSync === true) === (right.pendingSync === true) &&
    (left.localOnly === true) === (right.localOnly === true)
  );
}

function writeRecordEntry(
  organizationId: string | undefined,
  entry: StoredModelPreferenceRecordEntry,
  force: boolean
): void {
  const current = currentRecord();
  if (!force && sameRecordEntry(current[contextKey(organizationId)], entry)) {
    return;
  }
  store.set({ ...current, [contextKey(organizationId)]: entry });
  notify();
}

/**
 * Writes a local selection with the pending-sync marker. The explicit picker
 * path and pending selections use this, so a change is durable before (or
 * without) a server save.
 */
export function setPendingModelPreference(
  organizationId: string | undefined,
  selection: ModelPreferenceSelection,
  options: { force?: boolean } = {}
): StoredModelPreferenceRecordEntry {
  const entry: StoredModelPreferenceRecordEntry = {
    model: selection.model,
    variant: selection.variant ?? '',
    pendingSync: true,
  };
  writeRecordEntry(organizationId, entry, options.force ?? false);
  return entry;
}

/**
 * Persist the per-organization default locally. The server `lastSelected`
 * selection is user-global, so a per-organization settings write must neither
 * overwrite it nor be overwritten by its reconciliation.
 */
export function setDefaultModelForContext(
  organizationId: string | undefined,
  entry: ModelPreferenceEntry
): void {
  resetPendingModelPreferenceSyncAttempt(organizationId);
  writeRecordEntry(
    organizationId,
    { model: entry.model, variant: entry.variant, localOnly: true },
    true
  );
}

/**
 * Mirrors a server-confirmed selection into the local cache. A pending local
 * selection is never overwritten by a server read.
 */
export function mirrorServerModelPreference(
  organizationId: string | undefined,
  selection: ModelPreferenceSelection
): void {
  const current = currentRecord();
  const existing = current[contextKey(organizationId)];
  if (existing?.pendingSync === true && existing.model.length > 0) {
    return;
  }
  if (existing?.localOnly === true) {
    return;
  }
  // An explicit local clear (including one persisted before the local-only
  // marker existed) stays cleared until the user picks a model again.
  if (existing?.model === '') {
    return;
  }
  const variant = selection.variant ?? '';
  if (existing?.model === selection.model && existing.variant === variant) {
    return;
  }
  writeRecordEntry(organizationId, { model: selection.model, variant }, false);
}

/**
 * Confirms the selection a successful server save owns, clearing the pending
 * marker only when the local entry still matches it.
 */
export function confirmServerModelPreference(
  organizationId: string | undefined,
  selection: ModelPreferenceSelection
): void {
  const current = currentRecord();
  const existing = current[contextKey(organizationId)];
  if (existing?.localOnly === true) {
    return;
  }
  const variant = selection.variant ?? '';
  if (existing && (existing.model !== selection.model || existing.variant !== variant)) {
    return;
  }
  writeRecordEntry(organizationId, { model: selection.model, variant }, false);
  resetPendingModelPreferenceSyncAttempt(organizationId);
}
