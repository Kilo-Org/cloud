import { storage } from '#imports';
import {
  ACCOUNT_STORE_KEYS as KEYS,
  accountScopeGeneration,
  scopedStoreKey,
} from '@/src/shared/account-scope';
import { z } from 'zod';

const draftsSchema = z.record(z.string(), z.string());
export const DRAFT_PERSIST_DEBOUNCE_MS = 250;

let storedDrafts: Record<string, string> = {};
let isHydrated = false;
let hydrateGeneration = 0;
let activeScopeGeneration = accountScopeGeneration();
const localWrites = new Map<string, string | undefined>();
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

const normalizeDraft = (text: string): string | undefined => (text === '' ? undefined : text);

const getDraftSnapshot = () => {
  const snapshot = { ...storedDrafts };

  for (const [conversationId, text] of localWrites) {
    if (text === undefined) {
      delete snapshot[conversationId];
    } else {
      snapshot[conversationId] = text;
    }
  }

  return snapshot;
};

const cancelDebounceTimer = () => {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
};

let isWriteInFlight = false;
let hasPendingWrite = false;
let isDirty = false;
let activeFlush: { promise: Promise<void> } | null = null;

const resetScopeState = (): void => {
  cancelDebounceTimer();
  hydrateGeneration += 1;
  hasPendingWrite = false;
  isDirty = false;
  storedDrafts = {};
  localWrites.clear();
  isHydrated = false;
  isWriteInFlight = false;
  activeFlush = null;
};

/*
 * Drafts belong to the account that was active when they were typed. Any work
 * still queued for the previous scope is dropped instead of being flushed
 * through the new scope's key.
 */
const syncAccountScope = (): number => {
  const generation = accountScopeGeneration();

  if (generation !== activeScopeGeneration) {
    activeScopeGeneration = generation;
    resetScopeState();
  }

  return generation;
};

const applySnapshot = (snapshot: Record<string, string>): void => {
  storedDrafts = snapshot;

  for (const [conversationId, text] of localWrites) {
    if (text === snapshot[conversationId]) {
      localWrites.delete(conversationId);
    }
  }

  if (!hasPendingWrite) {
    isDirty = false;
  }
};

const writeSnapshot = async (scopeGeneration: number): Promise<void> => {
  hasPendingWrite = false;
  const generation = hydrateGeneration;
  const key = scopedStoreKey(KEYS.agentDrafts);
  const snapshot = getDraftSnapshot();

  if (activeScopeGeneration !== scopeGeneration || accountScopeGeneration() !== scopeGeneration) {
    return;
  }

  try {
    await storage.setItem(key, snapshot);

    if (
      generation === hydrateGeneration &&
      activeScopeGeneration === scopeGeneration &&
      accountScopeGeneration() === scopeGeneration
    ) {
      applySnapshot(snapshot);
    }
  } catch {
    // A rejected write must not escape as an unhandled rejection: the in-memory draft stays authoritative and the next flush retries the latest snapshot.
    if (
      generation === hydrateGeneration &&
      activeScopeGeneration === scopeGeneration &&
      accountScopeGeneration() === scopeGeneration
    ) {
      isDirty = true;
    }
  }
};

/*
 * At most one write is in flight; an edit that lands while it runs marks the
 * snapshot dirty and the loop writes the latest one afterwards, so a burst of
 * keystrokes cannot queue a write per key or finish out of order.
 */
const flushDrafts = (): Promise<void> => {
  const generation = accountScopeGeneration();
  if (generation !== activeScopeGeneration) {
    activeScopeGeneration = generation;
    resetScopeState();
  }

  if (!isHydrated || !isDirty) {
    return Promise.resolve();
  }

  if (activeFlush) {
    return activeFlush.promise;
  }

  const isCurrentScope = (): boolean =>
    activeScopeGeneration === generation && accountScopeGeneration() === generation;
  const shouldContinueFlush = (): boolean => isCurrentScope() && hasPendingWrite && isDirty;
  const flushEntry = { promise: Promise.resolve() };
  const runFlush = async (): Promise<void> => {
    isWriteInFlight = true;

    try {
      do {
        if (!isCurrentScope()) {
          break;
        }
        // eslint-disable-next-line no-await-in-loop -- one write at a time is the point; the loop only re-runs when an edit landed mid-write.
        await writeSnapshot(generation);
      } while (shouldContinueFlush());
    } finally {
      if (isCurrentScope()) {
        isWriteInFlight = false;
      }
      // Clear the in-flight handle synchronously when this flush still owns it.
      // A late edit then starts a fresh flush instead of joining this stale one.
      if (activeFlush === flushEntry) {
        activeFlush = null;
      }
    }
  };

  flushEntry.promise = runFlush();
  activeFlush = flushEntry;

  return flushEntry.promise;
};

const markDirty = () => {
  isDirty = true;

  if (isWriteInFlight) {
    hasPendingWrite = true;
  }
};

export const hydrateStoredDrafts = async (): Promise<Record<string, string>> => {
  syncAccountScope();
  const generation = hydrateGeneration;
  const scopeGeneration = activeScopeGeneration;

  if (!isHydrated) {
    const key = scopedStoreKey(KEYS.agentDrafts);
    const parsed = draftsSchema.safeParse(await storage.getItem(key));

    // A sign-out cleared the drafts or the account scope switched while this read was in flight: its reset wins, so the map must not be restored.
    if (generation !== hydrateGeneration || scopeGeneration !== accountScopeGeneration()) {
      return {};
    }

    storedDrafts = parsed.success ? parsed.data : {};
    isHydrated = true;
  }

  const snapshot = getDraftSnapshot();

  if (localWrites.size > 0) {
    await flushDrafts();
    // The flush awaited above can span a sign-out or an account switch: its reset wins, so the pre-await snapshot must not be returned.
    if (generation !== hydrateGeneration || scopeGeneration !== accountScopeGeneration()) {
      return {};
    }
  }

  return snapshot;
};

export const schedulePersistDraft = (conversationId: string, text: string): void => {
  syncAccountScope();
  localWrites.set(conversationId, normalizeDraft(text));
  markDirty();

  if (!isHydrated) {
    return;
  }

  cancelDebounceTimer();
  const timer = setTimeout(() => {
    if (debounceTimer !== timer) {
      return;
    }
    debounceTimer = null;
    void flushDrafts();
  }, DRAFT_PERSIST_DEBOUNCE_MS);
  debounceTimer = timer;
};

export const flushStoredDrafts = async (): Promise<void> => {
  cancelDebounceTimer();
  await flushDrafts();
};

export const persistDraft = (conversationId: string, text: string): void => {
  syncAccountScope();
  const next = normalizeDraft(text);
  const current = localWrites.has(conversationId)
    ? localWrites.get(conversationId)
    : storedDrafts[conversationId];

  if (isHydrated && !isDirty && next === current) {
    return;
  }

  cancelDebounceTimer();
  localWrites.set(conversationId, next);
  markDirty();

  if (isHydrated) {
    void flushDrafts();
  }
};

/*
 * Drop every draft, in memory and on disk. Sign-out calls this because
 * conversation ids are deterministic (conversation-1, ...): leaving the module
 * state in place would hand the next account's panel the previous user's
 * unsent message text on its first hydrate.
 */
export const clearStoredDrafts = async (): Promise<void> => {
  syncAccountScope();
  cancelDebounceTimer();
  hydrateGeneration += 1;
  hasPendingWrite = false;
  isDirty = false;
  storedDrafts = {};
  localWrites.clear();
  // The empty state is authoritative; a hydrate must not read the old map back.
  isHydrated = true;

  try {
    await storage.removeItem(scopedStoreKey(KEYS.agentDrafts));
  } catch {
    // The in-memory reset above already keeps the drafts from crossing accounts.
  }
};
