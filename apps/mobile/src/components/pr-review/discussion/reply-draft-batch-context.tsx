// Batched reply-draft loading for expanded review threads. One provider reads
// every expanded thread's draft in a single encryptedKv.getItems() call so a
// PR discussion with E expanded threads never runs E SQLCipher point queries on
// open or remount. Standalone ReplyInput mounts fall back to their own loader.

import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from 'react';

import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { isStringDraft, loadDrafts } from '@/lib/persist/drafts';

/** One thread's loaded draft state; `settled` is false until the batch lands. */
export type ReplyDraftBatchEntry = {
  readonly settled: boolean;
  readonly value: string | null;
};

const UNSETTLED_ENTRY: ReplyDraftBatchEntry = { settled: false, value: null };

type ReplyDraftBatchMap = ReadonlyMap<string, ReplyDraftBatchEntry>;

// Null means "not inside a provider": ReplyInput uses that to keep its
// standalone loader path. A Map means the provider owns the batch state.
const ReplyDraftBatchContext = createContext<ReplyDraftBatchMap | null>(null);

type ReplyDraftBatchProviderProps = {
  readonly entityKeys: readonly string[];
  readonly children: ReactNode;
};

export function ReplyDraftBatchProvider({
  entityKeys,
  children,
}: Readonly<ReplyDraftBatchProviderProps>) {
  const { userId, isLoading: isIdentityLoading } = useCurrentUserId();
  const identity = `${userId ?? 'anonymous'}\u0000${isIdentityLoading ? 'loading' : 'ready'}`;
  const [prevIdentity, setPrevIdentity] = useState(identity);
  const entriesRef = useRef<Map<string, ReplyDraftBatchEntry>>(new Map());
  const [entries, setEntries] = useState<Map<string, ReplyDraftBatchEntry>>(entriesRef.current);
  const generationRef = useRef(0);
  // Signature keeps the effect stable for equal key sets while still reloading
  // when the expanded-thread set changes. The key strings are delimiter-safe
  // because they never carry the NUL separator.
  const activeKeysSignature = [...new Set(entityKeys)].join('\u0000');

  if (prevIdentity !== identity) {
    // Reset synchronously on the identity-change render so no child ever seeds
    // from the previous account's or identity phase's settled value.
    setPrevIdentity(identity);
    entriesRef.current = new Map();
    setEntries(entriesRef.current);
    generationRef.current += 1;
  }

  useEffect(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    const activeKeys = activeKeysSignature === '' ? [] : activeKeysSignature.split('\u0000');
    const wanted = new Set(activeKeys);

    // Prune keys whose thread collapsed so a re-expanded thread re-reads its
    // latest stored draft instead of reviving a stale settled entry.
    const current = entriesRef.current;
    let pruned = false;
    for (const key of current.keys()) {
      if (!wanted.has(key)) {
        pruned = true;
        break;
      }
    }
    let working = current;
    if (pruned) {
      working = new Map<string, ReplyDraftBatchEntry>();
      for (const [key, entry] of current) {
        if (wanted.has(key)) {
          working.set(key, entry);
        }
      }
      entriesRef.current = working;
      setEntries(working);
    }

    const missing = activeKeys.filter(key => !working.has(key));
    if (!userId) {
      if (!isIdentityLoading && missing.length > 0) {
        const settled = new Map(working);
        for (const key of missing) {
          settled.set(key, { settled: true, value: null });
        }
        entriesRef.current = settled;
        setEntries(settled);
      }
      return undefined;
    }
    if (missing.length === 0) {
      return undefined;
    }
    void (async () => {
      const loaded = await loadDrafts(userId, missing, isStringDraft);
      if (generationRef.current !== generation) {
        return;
      }
      const next = new Map(entriesRef.current);
      let changed = false;
      for (const key of missing) {
        if (!next.has(key)) {
          next.set(key, { settled: true, value: loaded.get(key) ?? null });
          changed = true;
        }
      }
      if (changed) {
        entriesRef.current = next;
        setEntries(next);
      }
    })();
    return () => {
      generationRef.current += 1;
    };
  }, [activeKeysSignature, isIdentityLoading, userId]);

  return (
    <ReplyDraftBatchContext.Provider value={entries}>{children}</ReplyDraftBatchContext.Provider>
  );
}

/**
 * Returns the batched entry for one thread key, the unsettled entry while the
 * batch is still loading, or null when mounted outside a provider (standalone
 * fallback).
 */
export function useReplyDraftBatchEntry(entityKey: string): ReplyDraftBatchEntry | null {
  const entries = useContext(ReplyDraftBatchContext);
  if (entries === null) {
    return null;
  }
  return entries.get(entityKey) ?? UNSETTLED_ENTRY;
}
