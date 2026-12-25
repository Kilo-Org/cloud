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
  /** Paths in `snapshot.paths`, for O(1) per-path reads and reload diffs. */
  viewedPaths: Set<string>;
  listeners: Set<() => void>;
  /** Per-path listeners so a single toggle re-renders only that file's row. */
  pathListeners: Map<string, Set<() => void>>;
  /** The first read for this entry has been started. */
  started: boolean;
  /** Reads started for this entry, so an older read cannot publish over a newer one. */
  readSeq: number;
  /** Toggles of this entry whose durable write has not settled yet. */
  writes: number;
};

const entries = new Map<string, ViewedFilesEntry>();

function storeKey(ref: ViewedFilesRef, headSha: string): string {
  return `${viewedFilesKey(ref)}|${headSha}`;
}

function createEntry(ref: ViewedFilesRef, headSha: string): ViewedFilesEntry {
  return {
    ref,
    headSha,
    snapshot: PENDING,
    viewedPaths: new Set(),
    listeners: new Set(),
    pathListeners: new Map(),
    started: false,
    readSeq: 0,
    writes: 0,
  };
}

function releaseIfUnused(key: string, entry: ViewedFilesEntry): void {
  if (entry.listeners.size === 0 && entry.pathListeners.size === 0) {
    entries.delete(key);
  }
}

export function getViewedFilesSnapshot(ref: ViewedFilesRef, headSha: string): ViewedFilesSnapshot {
  return entries.get(storeKey(ref, headSha))?.snapshot ?? PENDING;
}

/** Read one path's viewed state without subscribing to the whole set. */
export function getViewedFileState(ref: ViewedFilesRef, headSha: string, path: string): boolean {
  return entries.get(storeKey(ref, headSha))?.viewedPaths.has(path) ?? false;
}

function notifyFullListeners(entry: ViewedFilesEntry): void {
  for (const listener of entry.listeners) {
    listener();
  }
}

function notifyPathListeners(entry: ViewedFilesEntry, path: string): void {
  const listeners = entry.pathListeners.get(path);
  if (!listeners) {
    return;
  }
  for (const listener of listeners) {
    listener();
  }
}

function publish(entry: ViewedFilesEntry, snapshot: ViewedFilesSnapshot): void {
  const nextViewed = new Set(snapshot.paths);
  const changedPaths: string[] = [];
  for (const path of entry.viewedPaths) {
    if (!nextViewed.has(path)) {
      changedPaths.push(path);
    }
  }
  for (const path of nextViewed) {
    if (!entry.viewedPaths.has(path)) {
      changedPaths.push(path);
    }
  }
  entry.viewedPaths = nextViewed;
  entry.snapshot = snapshot;
  notifyFullListeners(entry);
  for (const path of changedPaths) {
    notifyPathListeners(entry, path);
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
  const key = storeKey(ref, headSha);
  let entry = entries.get(key);
  if (!entry) {
    entry = createEntry(ref, headSha);
    entries.set(key, entry);
  }
  entry.listeners.add(listener);
  if (!entry.started) {
    entry.started = true;
    void loadViewedFiles(key, entry);
  }
  return () => {
    const current = entries.get(key);
    if (!current) {
      return;
    }
    current.listeners.delete(listener);
    releaseIfUnused(key, current);
  };
}

/**
 * Subscribe to one path within a PR's viewed set. The reader is notified only
 * when that path's membership changes, so toggling a file re-renders its row
 * without waking every other file row.
 */
// eslint-disable-next-line max-params -- ref, headSha, path and listener are the independent subscription inputs
export function subscribeViewedFile(
  ref: ViewedFilesRef,
  headSha: string,
  path: string,
  listener: () => void
): () => void {
  const key = storeKey(ref, headSha);
  let entry = entries.get(key);
  if (!entry) {
    entry = createEntry(ref, headSha);
    entries.set(key, entry);
  }
  let pathListeners = entry.pathListeners.get(path);
  if (!pathListeners) {
    pathListeners = new Set();
    entry.pathListeners.set(path, pathListeners);
  }
  pathListeners.add(listener);
  if (!entry.started) {
    entry.started = true;
    void loadViewedFiles(key, entry);
  }
  return () => {
    const current = entries.get(key);
    if (!current) {
      return;
    }
    const listeners = current.pathListeners.get(path);
    if (listeners) {
      listeners.delete(listener);
      if (listeners.size === 0) {
        current.pathListeners.delete(path);
      }
    }
    releaseIfUnused(key, current);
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
    const wasViewed = entry.viewedPaths.has(path);
    if (wasViewed) {
      entry.viewedPaths.delete(path);
    } else {
      entry.viewedPaths.add(path);
    }
    const nextPaths = wasViewed
      ? current.filter(existing => existing !== path)
      : [...current, path];
    entry.snapshot = Object.freeze({
      paths: Object.freeze(nextPaths),
      isLoading: entry.snapshot.isLoading,
    });
    notifyFullListeners(entry);
    notifyPathListeners(entry, path);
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
