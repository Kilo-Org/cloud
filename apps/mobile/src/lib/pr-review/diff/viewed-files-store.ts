// The PR-review viewed-files store: one process-wide source of truth for the
// per-PR viewed set, read through `useSyncExternalStore`.
//
// The durable set lives in SecureStore (`viewed-files.ts`) behind a
// process-lifetime parse cache. Before this store, every mounted consumer (the
// Files list and the file-navigator sheet over it) kept its own `useState`
// copy plus its own loading flag and re-read the durable map after any toggle
// through a module-level notifier. The state already lived outside React, so
// the store is now the only reader: `usePrReviewViewedFiles` subscribes to it
// and the toggle path publishes an optimistic snapshot before the durable
// write, then re-reads every open key so the two surfaces agree.
//
// Identity: a snapshot is keyed by `viewedFilesKey(ref)` (provider-scoped,
// identity rule 17) plus the head SHA — the same keying the durable map uses.
//
// Lifetime: an entry exists only while at least one listener is subscribed, so
// the first listener starts the read (`PENDING`, then the resolved set) and the
// last unsubscribe drops it. A remount re-reads and shows `isLoading: true`
// again, exactly like the old `useState` lifetime.

import {
  getViewedFiles,
  toggleViewedFile,
  viewedFilesKey,
  type ViewedFilesRef,
} from '@/lib/pr-review/viewed-files';

/** The immutable view of one PR's viewed set that the hook renders. */
export type ViewedFilesSnapshot = Readonly<{
  paths: readonly string[];
  isLoading: boolean;
}>;

// Returned for a key with no entry. `useSyncExternalStore` requires a
// referentially stable snapshot (a fresh object each read would re-render
// forever), so `getViewedFilesSnapshot` never allocates — it hands back this
// frozen constant until the key resolves its first read.
const PENDING: ViewedFilesSnapshot = Object.freeze({
  paths: Object.freeze([] as string[]),
  isLoading: true,
});

type ViewedFilesEntry = {
  ref: ViewedFilesRef;
  headSha: string;
  snapshot: ViewedFilesSnapshot;
  /** O(1) membership mirror of `snapshot.paths` for per-path readers. */
  pathSet: ReadonlySet<string>;
  /** Listeners subscribed to the whole set (header counts, navigator). */
  listeners: Set<() => void>;
  /** Listeners subscribed to one path (a row's mark-viewed toggle). */
  pathListeners: Map<string, Set<() => void>>;
  /** The first read for this entry has been started. */
  started: boolean;
  /** Reads started for this entry, so an older read cannot publish over a newer one. */
  readSeq: number;
  /** Toggles of this entry whose durable write has not settled yet. */
  writes: number;
};

const entries = new Map<string, ViewedFilesEntry>();
const EMPTY_PATH_SET: ReadonlySet<string> = new Set();

function storeKey(ref: ViewedFilesRef, headSha: string): string {
  return `${viewedFilesKey(ref)}|${headSha}`;
}

function hasListeners(entry: ViewedFilesEntry): boolean {
  if (entry.listeners.size > 0) {
    return true;
  }
  for (const listeners of entry.pathListeners.values()) {
    if (listeners.size > 0) {
      return true;
    }
  }
  return false;
}

type EnsuredEntry = {
  key: string;
  entry: ViewedFilesEntry;
};

function ensureEntry(ref: ViewedFilesRef, headSha: string): EnsuredEntry {
  const key = storeKey(ref, headSha);
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      ref,
      headSha,
      snapshot: PENDING,
      pathSet: EMPTY_PATH_SET,
      listeners: new Set(),
      pathListeners: new Map(),
      started: false,
      readSeq: 0,
      writes: 0,
    };
    entries.set(key, entry);
  }
  return { key, entry };
}

function startLoadIfNeeded(key: string, entry: ViewedFilesEntry): void {
  if (entry.started) {
    return;
  }
  entry.started = true;
  void loadViewedFiles(key, entry);
}

export function getViewedFilesSnapshot(ref: ViewedFilesRef, headSha: string): ViewedFilesSnapshot {
  return entries.get(storeKey(ref, headSha))?.snapshot ?? PENDING;
}

/** O(1) read of one path's viewed state; false before a set resolves. */
export function getViewedFileSnapshot(ref: ViewedFilesRef, headSha: string, path: string): boolean {
  return entries.get(storeKey(ref, headSha))?.pathSet.has(path) ?? false;
}

function publish(entry: ViewedFilesEntry, snapshot: ViewedFilesSnapshot): void {
  const previousPathSet = entry.pathSet;
  const nextPathSet = new Set(snapshot.paths);
  entry.snapshot = snapshot;
  entry.pathSet = nextPathSet;
  for (const listener of entry.listeners) {
    listener();
  }
  // Whole-set listeners always fire (counts may change); per-path listeners
  // only fire when their path's membership actually changed, so toggling one
  // file never wakes the rows of every other file.
  for (const [path, listeners] of entry.pathListeners) {
    if (previousPathSet.has(path) !== nextPathSet.has(path)) {
      for (const listener of listeners) {
        listener();
      }
    }
  }
}

/** Read one entry's durable set; a failed read renders as an empty viewed set. */
async function readPaths(entry: ViewedFilesEntry): Promise<readonly string[]> {
  try {
    return await getViewedFiles(entry.ref, entry.headSha);
  } catch {
    // The pre-store `catch`: a rejected read shows exactly the empty set.
    return [];
  }
}

async function loadViewedFiles(key: string, entry: ViewedFilesEntry): Promise<void> {
  const seq = (entry.readSeq += 1);
  const paths = await readPaths(entry);
  // The entry can be dropped (last listener removed) or replaced (remount
  // subscribed again) while the read is in flight; a late result must never
  // serve the entry that now owns the key. The same goes for a read a newer
  // read already replaced.
  if (entries.get(key) !== entry || seq !== entry.readSeq) {
    return;
  }
  /* A read taken while this key's toggle is still writing holds the set from
     before that write, so publishing it would take the tick back off the path
     the person just ticked. The toggle's own revalidation publishes the durable
     truth once the write has settled. */
  if (entry.writes > 0) {
    return;
  }
  publish(entry, Object.freeze({ paths: Object.freeze([...paths]), isLoading: false }));
}

/**
 * Subscribe to one PR's viewed set. The first listener inserts the entry with
 * `PENDING` and starts the durable read; the last unsubscribe drops the entry.
 * Never notifies synchronously — React subscribes during commit.
 */
export function subscribeViewedFiles(
  ref: ViewedFilesRef,
  headSha: string,
  listener: () => void
): () => void {
  const { key, entry } = ensureEntry(ref, headSha);
  entry.listeners.add(listener);
  startLoadIfNeeded(key, entry);
  return () => {
    const current = entries.get(key);
    if (!current) {
      return;
    }
    current.listeners.delete(listener);
    if (!hasListeners(current)) {
      entries.delete(key);
    }
  };
}

/**
 * Subscribe to one path's viewed state for a PR. Joins the same entry (and
 * initial read) as `subscribeViewedFiles`; only notifies when this path's
 * membership changes. The last listener of either kind drops the entry.
 */
// eslint-disable-next-line max-params -- mirrors subscribeViewedFiles plus the subscribed path
export function subscribeViewedFile(
  ref: ViewedFilesRef,
  headSha: string,
  path: string,
  listener: () => void
): () => void {
  const { key, entry } = ensureEntry(ref, headSha);
  let listeners = entry.pathListeners.get(path);
  if (!listeners) {
    listeners = new Set();
    entry.pathListeners.set(path, listeners);
  }
  listeners.add(listener);
  startLoadIfNeeded(key, entry);
  return () => {
    const current = entries.get(key);
    if (!current) {
      return;
    }
    const currentListeners = current.pathListeners.get(path);
    if (currentListeners) {
      currentListeners.delete(listener);
      if (currentListeners.size === 0) {
        current.pathListeners.delete(path);
      }
    }
    if (!hasListeners(current)) {
      entries.delete(key);
    }
  };
}

/** Re-read the durable set for one open key, if anything is subscribed to it. */
export async function revalidateViewedFiles(ref: ViewedFilesRef, headSha: string): Promise<void> {
  const key = storeKey(ref, headSha);
  const entry = entries.get(key);
  if (!entry) {
    return;
  }
  await loadViewedFiles(key, entry);
}

/** Re-read every open key, so all mounted consumers of any PR catch up. */
export function revalidateAllViewedFiles(): void {
  for (const [key, entry] of entries) {
    void loadViewedFiles(key, entry);
  }
}

/**
 * Toggle one path: publish the flipped set immediately (optimistic — the
 * durable write is SecureStore, and the UI must not wait for it), then write
 * it and re-read every open key so the navigator sheet and the diff list
 * behind it agree (the pre-store `notifyViewedChange`).
 */
export async function applyViewedFilesToggle(
  ref: ViewedFilesRef,
  headSha: string,
  path: string
): Promise<void> {
  const entry = entries.get(storeKey(ref, headSha));
  if (entry) {
    /* A read already in flight was taken before this write, so it would publish
       the set this flip replaces; and the write is counted so a read started
       inside the window the write is open is dropped too. */
    entry.readSeq += 1;
    entry.writes += 1;
    const current = entry.snapshot.paths;
    const nextPaths = current.includes(path)
      ? current.filter(existing => existing !== path)
      : [...current, path];
    publish(
      entry,
      Object.freeze({ paths: Object.freeze(nextPaths), isLoading: entry.snapshot.isLoading })
    );
  }
  try {
    await toggleViewedFile({ ...ref, headSha, path });
  } finally {
    if (entry) {
      entry.writes -= 1;
    }
    revalidateAllViewedFiles();
  }
}

/** For tests: drop every entry so a swapped fake store gets a fresh read. */
export function resetViewedFilesStoreForTests(): void {
  entries.clear();
}
