import { storage } from '#imports';
import { scopedStoreKey } from '@/src/shared/account-scope';
import { z } from 'zod';

const draftStorageKey = 'local:kiloAgentDrafts';
const draftsSchema = z.record(z.string(), z.string());

let storedDrafts: Record<string, string> = {};
let isHydrated = false;
let hydrateGeneration = 0;
const localWrites = new Map<string, string | undefined>();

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

const writeDrafts = (): Promise<void> =>
  storage.setItem(scopedStoreKey(draftStorageKey), getDraftSnapshot());

let isWriteInFlight = false;
let hasPendingWrite = false;

/*
 * At most one write is in flight; an edit that lands while it runs marks the
 * snapshot dirty and the loop writes the latest one afterwards, so a burst of
 * keystrokes cannot queue a write per key or finish out of order.
 */
const flushDrafts = async (): Promise<void> => {
  if (isWriteInFlight) {
    hasPendingWrite = true;
    return;
  }

  isWriteInFlight = true;

  try {
    do {
      hasPendingWrite = false;

      try {
        // eslint-disable-next-line no-await-in-loop -- one write at a time is the point; the loop only re-runs when an edit landed mid-write.
        await writeDrafts();
      } catch {
        // A rejected write must not escape as an unhandled rejection: the in-memory draft stays authoritative and the next write retries the latest snapshot.
      }
    } while (hasPendingWrite);
  } finally {
    isWriteInFlight = false;
  }
};

export const hydrateStoredDrafts = async (): Promise<Record<string, string>> => {
  if (!isHydrated) {
    const generation = hydrateGeneration;
    const parsed = draftsSchema.safeParse(await storage.getItem(scopedStoreKey(draftStorageKey)));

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

export const persistDraft = (conversationId: string, text: string): void => {
  localWrites.set(conversationId, text === '' ? undefined : text);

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
  hydrateGeneration += 1;
  hasPendingWrite = false;
  storedDrafts = {};
  localWrites.clear();
  // The empty state is authoritative; a hydrate must not read the old map back.
  isHydrated = true;

  try {
    await storage.removeItem(scopedStoreKey(draftStorageKey));
  } catch {
    // The in-memory reset above already keeps the drafts from crossing accounts.
  }
};
