import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useSyncExternalStore,
} from 'react';

import { AGENT_ATTACHMENT_MAX_FILES } from '@/lib/agent-attachments/constants';

export type AttachmentProgress = number | null;

type ProgressListener = () => void;

/**
 * Per-attachment progress channel owned by one upload hook. Intermediate
 * progress is published here instead of replacing the hook's attachment list,
 * so only the affected chip re-renders while the strip owner stays untouched.
 * Entries are bounded by the attachment limit and deleted when an attempt is
 * removed, replaced, reset, completed, or unmounted.
 */
export type AttachmentProgressStore = {
  getProgress: (id: string) => AttachmentProgress | undefined;
  subscribe: (id: string, listener: ProgressListener) => () => void;
  publish: (id: string, progress: AttachmentProgress) => void;
  publishBatch: (updates: ReadonlyMap<string, AttachmentProgress>) => void;
  delete: (id: string) => void;
  clear: () => void;
  size: () => number;
};

export function createAttachmentProgressStore(
  maxEntries: number = AGENT_ATTACHMENT_MAX_FILES
): AttachmentProgressStore {
  const entries = new Map<string, AttachmentProgress>();
  const listeners = new Map<string, Set<ProgressListener>>();

  function notify(id: string) {
    const set = listeners.get(id);
    if (!set) {
      return;
    }
    const snapshot = new Set(set);
    for (const listener of snapshot) {
      listener();
    }
  }

  function setProgress(id: string, progress: AttachmentProgress) {
    const previous = entries.get(id);
    if (previous !== undefined && Object.is(previous, progress)) {
      return;
    }
    if (previous === undefined && entries.size >= maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) {
        entries.delete(oldest);
        notify(oldest);
      }
    }
    entries.set(id, progress);
    notify(id);
  }

  return {
    getProgress: id => entries.get(id),
    subscribe: (id, listener) => {
      let set = listeners.get(id);
      if (!set) {
        set = new Set();
        listeners.set(id, set);
      }
      set.add(listener);
      return () => {
        const current = listeners.get(id);
        if (!current) {
          return;
        }
        current.delete(listener);
        if (current.size === 0) {
          listeners.delete(id);
        }
      };
    },
    publish: setProgress,
    publishBatch: updates => {
      for (const [id, progress] of updates) {
        setProgress(id, progress);
      }
    },
    delete: id => {
      if (!entries.delete(id)) {
        return;
      }
      notify(id);
    },
    clear: () => {
      if (entries.size === 0) {
        return;
      }
      entries.clear();
      const ids = new Set(listeners.keys());
      for (const id of ids) {
        notify(id);
      }
    },
    size: () => entries.size,
  };
}

const AttachmentProgressContext = createContext<AttachmentProgressStore | null>(null);

export function AttachmentProgressProvider({
  store,
  children,
}: Readonly<{ store?: AttachmentProgressStore | null; children: ReactNode }>) {
  return (
    <AttachmentProgressContext.Provider value={store ?? null}>
      {children}
    </AttachmentProgressContext.Provider>
  );
}

/**
 * Read one attachment's live progress from its upload store, falling back to
 * the attachment's own value when no provider is mounted (for example the
 * standalone strip fixture). The subscription is chip-scoped.
 */
export function useAttachmentProgress(
  id: string,
  fallback: AttachmentProgress
): AttachmentProgress {
  const store = useContext(AttachmentProgressContext);
  const subscribe = useCallback(
    (listener: ProgressListener) => {
      if (!store) {
        return () => undefined;
      }
      return store.subscribe(id, listener);
    },
    [store, id]
  );
  const getSnapshot = useCallback(() => {
    if (!store) {
      return fallback;
    }
    const value = store.getProgress(id);
    return value === undefined ? fallback : value;
  }, [store, id, fallback]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
