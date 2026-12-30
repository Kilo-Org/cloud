import { useCallback, useSyncExternalStore } from 'react';
import { AGENT_ATTACHMENT_MAX_FILES } from '@/lib/agent-attachments/constants';

type AttachmentProgressListener = () => void;

type ProgressEntry = {
  progress: number | null;
  hasProgress: boolean;
  listeners: Set<AttachmentProgressListener>;
};

/**
 * Live upload progress for one upload hook instance. Attachment status, order,
 * ownership, admission and terminal transitions stay in the hook's attachment
 * state; only in-flight progress ticks publish here so a frame of progress
 * wakes the chip that changed instead of the whole composer.
 *
 * This is live state, never a reusable cache: entries are bounded by the
 * composer's file limit, and removal, replacement, reset, optimistic clear and
 * unmount retire both entries and their subscriptions.
 */
export type AttachmentProgressStore = {
  subscribe: (id: string, listener: AttachmentProgressListener) => () => void;
  getSnapshot: (id: string, fallback: number | null) => number | null;
  publish: (id: string, progress: number | null) => void;
  retire: (id: string) => void;
  clear: () => void;
  size: () => number;
};

export function createAttachmentProgressStore(
  maxEntries: number = AGENT_ATTACHMENT_MAX_FILES
): AttachmentProgressStore {
  const limit = Math.max(1, Math.floor(maxEntries));
  const entries = new Map<string, ProgressEntry>();

  function ensureEntry(id: string): ProgressEntry | null {
    const existing = entries.get(id);
    if (existing) {
      return existing;
    }
    if (entries.size >= limit) {
      // Never evict an entry with listeners or unresolved progress: that would
      // silently detach a mounted chip. Retire stale empty entries first, and
      // otherwise refuse the new entry; lifecycle retirement frees slots.
      for (const [entryId, entry] of entries) {
        if (entry.listeners.size === 0 && !entry.hasProgress) {
          entries.delete(entryId);
          break;
        }
      }
      if (entries.size >= limit) {
        return null;
      }
    }
    const entry: ProgressEntry = {
      progress: null,
      hasProgress: false,
      listeners: new Set(),
    };
    entries.set(id, entry);
    return entry;
  }

  return {
    subscribe(id, listener) {
      const entry = ensureEntry(id);
      if (!entry) {
        return () => undefined;
      }
      entry.listeners.add(listener);
      return () => {
        const current = entries.get(id);
        if (!current) {
          return;
        }
        current.listeners.delete(listener);
        if (current.listeners.size === 0 && !current.hasProgress) {
          entries.delete(id);
        }
      };
    },
    getSnapshot(id, fallback) {
      const entry = entries.get(id);
      return entry?.hasProgress ? entry.progress : fallback;
    },
    publish(id, progress) {
      const entry = ensureEntry(id);
      if (!entry || (entry.hasProgress && entry.progress === progress)) {
        return;
      }
      entry.progress = progress;
      entry.hasProgress = true;
      for (const listener of entry.listeners) {
        listener();
      }
    },
    retire(id) {
      const entry = entries.get(id);
      if (!entry) {
        return;
      }
      entries.delete(id);
      entry.listeners.clear();
    },
    clear() {
      for (const entry of entries.values()) {
        entry.listeners.clear();
      }
      entries.clear();
    },
    size() {
      return entries.size;
    },
  };
}

/**
 * Read one attachment's live progress from the store when one is supplied,
 * falling back to the progress carried by the static attachment fixture.
 */
export function useAttachmentProgress(
  store: AttachmentProgressStore | undefined,
  id: string,
  fallback: number | null
): number | null {
  const subscribe = useCallback(
    (listener: AttachmentProgressListener) => {
      if (!store) {
        return () => undefined;
      }
      return store.subscribe(id, listener);
    },
    [store, id]
  );
  const getSnapshot = useCallback(
    () => (store ? store.getSnapshot(id, fallback) : fallback),
    [store, id, fallback]
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
