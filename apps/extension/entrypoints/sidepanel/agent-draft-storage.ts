import { storage } from '#imports';
import { AGENT_DRAFT_STORAGE_KEY, scopedStoreKey } from '@/src/shared/account-scope';
import { z } from 'zod';

const draftsSchema = z.record(z.string(), z.string());
export const DRAFT_PERSIST_DEBOUNCE_MS = 250;

let storedDrafts: Record<string, string> = {};
let isHydrated = false;
let hydrateGeneration = 0;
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
let activeFlush: Promise<void> | null = null;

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

const writeSnapshot = async (): Promise<void> => {
  hasPendingWrite = false;
  const generation = hydrateGeneration;
  const snapshot = getDraftSnapshot();

  try {
    await storage.setItem(scopedStoreKey(AGENT_DRAFT_STORAGE_KEY), snapshot);

    if (generation === hydrateGeneration) {
      applySnapshot(snapshot);
    }
  } catch {
    // A rejected write must not escape as an unhandled rejection: the in-memory draft stays authoritative and the next flush retries the latest snapshot.
    if (generation === hydrateGeneration) {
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
  if (!isHydrated || !isDirty) {
    return Promise.resolve();
  }

  if (activeFlush) {
    return activeFlush;
  }

  const shouldContinueFlush = (): boolean => hasPendingWrite && isDirty;
  const runFlush = async (): Promise<void> => {
    isWriteInFlight = true;

    try {
      do {
        // eslint-disable-next-line no-await-in-loop -- one write at a time is the point; the loop only re-runs when an edit landed mid-write.
        await writeSnapshot();
      } while (shouldContinueFlush());
    } finally {
      isWriteInFlight = false;
      // Clear the in-flight handle synchronously.
      // A late edit then starts a fresh flush instead of joining this stale one.
      activeFlush = null;
    }
  };

  activeFlush = runFlush();

  return activeFlush;
};

const markDirty = () => {
  isDirty = true;

  if (isWriteInFlight) {
    hasPendingWrite = true;
  }
};

export const hydrateStoredDrafts = async (): Promise<Record<string, string>> => {
  if (!isHydrated) {
    const generation = hydrateGeneration;
    const parsed = draftsSchema.safeParse(
      await storage.getItem(scopedStoreKey(AGENT_DRAFT_STORAGE_KEY))
    );

    // A sign-out cleared the drafts while this read was in flight: its reset wins, so the map it removed must not be restored.
    if (generation !== hydrateGeneration) {
      return {};
    }

    storedDrafts = parsed.success ? parsed.data : {};
    isHydrated = true;
  }

  const snapshot = getDraftSnapshot();

  if (localWrites.size > 0) {
    await flushDrafts();
  }

  return snapshot;
};

export const schedulePersistDraft = (conversationId: string, text: string): void => {
  localWrites.set(conversationId, normalizeDraft(text));
  markDirty();

  if (!isHydrated) {
    return;
  }

  cancelDebounceTimer();
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void flushDrafts();
  }, DRAFT_PERSIST_DEBOUNCE_MS);
};

export const flushStoredDrafts = async (): Promise<void> => {
  cancelDebounceTimer();
  await flushDrafts();
};

export const persistDraft = (conversationId: string, text: string): void => {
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
  cancelDebounceTimer();
  hydrateGeneration += 1;
  hasPendingWrite = false;
  isDirty = false;
  storedDrafts = {};
  localWrites.clear();
  // The empty state is authoritative; a hydrate must not read the old map back.
  isHydrated = true;

  try {
    await storage.removeItem(scopedStoreKey(AGENT_DRAFT_STORAGE_KEY));
  } catch {
    // The in-memory reset above already keeps the drafts from crossing accounts.
  }
};
