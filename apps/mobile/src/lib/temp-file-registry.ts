import { File, Paths } from 'expo-file-system';
import { z } from 'zod';

const REGISTRY_FILENAME = 'temp-file-registry.json';

/** Age after which the default reap deletes a registered temp file. */
export const TEMP_FILE_TTL_MS = 24 * 60 * 60 * 1000;

const tempFileEntrySchema = z.object({
  uri: z.string(),
  createdAt: z.number(),
});

const registrySchema = z.array(tempFileEntrySchema);

/** In-memory registry (uri -> createdAt), lazily loaded from disk on first use. */
let entries: Map<string, number> | null = null;

/** True when an in-memory mutation has not been flushed to disk yet. */
let dirty = false;
/** True when a microtask flush has been scheduled but not started. */
let scheduled = false;
/** True while an async write is in flight. */
let writing = false;
/** Incremented by test resets so stale microtasks/writes are ignored. */
let generation = 0;

function registryFile(): File {
  return new File(Paths.cache, REGISTRY_FILENAME);
}

function loadEntries(): Map<string, number> {
  if (entries !== null) {
    return entries;
  }
  const loaded = new Map<string, number>();
  try {
    const file = registryFile();
    if (file.exists) {
      const parsed = registrySchema.safeParse(JSON.parse(file.textSync()));
      if (parsed.success) {
        for (const entry of parsed.data) {
          loaded.set(entry.uri, entry.createdAt);
        }
      }
    }
  } catch {
    // A missing, corrupt, or unreadable registry starts empty. Never throws.
  }
  entries = loaded;
  return loaded;
}

function serializeEntries(current: Map<string, number>): string {
  const list: { uri: string; createdAt: number }[] = [];
  for (const [uri, createdAt] of current) {
    list.push({ uri, createdAt });
  }
  return JSON.stringify(list);
}

function completeFlush(flushGeneration: number): void {
  if (flushGeneration !== generation) {
    return;
  }
  writing = false;
  if (dirty) {
    schedulePersist();
  }
}

function flush(): void {
  if (writing || !dirty) {
    return;
  }
  const flushGeneration = generation;
  dirty = false;
  writing = true;
  let payload = '';
  try {
    payload = serializeEntries(entries ?? new Map<string, number>());
  } catch {
    writing = false;
    return;
  }
  void (async () => {
    try {
      await registryFile().write(payload);
    } catch {
      // Best-effort: failures leave the in-memory map authoritative.
    } finally {
      completeFlush(flushGeneration);
    }
  })();
}

function schedulePersist(): void {
  dirty = true;
  if (scheduled || writing) {
    return;
  }
  scheduled = true;
  const scheduledGeneration = generation;
  queueMicrotask(() => {
    if (scheduledGeneration !== generation) {
      return;
    }
    scheduled = false;
    flush();
  });
}

type TempFileDeleteObserver = (uri: string) => void;

const deleteObservers = new Set<TempFileDeleteObserver>();

/** Observe URIs the reaper drops from the registry so owning caches can release
 *  their liveness marks. Returns an unsubscribe callback. */
export function observeTempFileDeletion(observer: TempFileDeleteObserver): () => void {
  deleteObservers.add(observer);
  return () => {
    deleteObservers.delete(observer);
  };
}

function notifyTempFileDeleted(uri: string): void {
  for (const observer of deleteObservers) {
    try {
      observer(uri);
    } catch {
      // Bookkeeping hooks must never abort the reap.
    }
  }
}

function deleteRegisteredFile(uri: string): void {
  try {
    const file = new File(uri);
    if (file.exists) {
      file.delete();
    }
  } catch {
    // A missing or undeletable file must never abort the reap.
  } finally {
    notifyTempFileDeleted(uri);
  }
}

/**
 * Register app-owned temp files for later reaping. Idempotent per URI, but a
 * second registration refreshes `createdAt`: downloads reuse a deterministic
 * cache filename, so re-sharing the same file rewrites that URI and the TTL
 * must run from the newest write. Keeping the first timestamp would let the
 * next reap delete a copy the receiving app is still reading. Empty batches
 * are a no-op; non-empty mutations persist once per coalesced burst.
 */
export function registerTempFiles(uris: readonly string[]): void {
  if (uris.length === 0) {
    return;
  }
  const current = loadEntries();
  const now = Date.now();
  for (const uri of uris) {
    current.set(uri, now);
  }
  schedulePersist();
}

/** Register a single app-owned temp file for later reaping. */
export function registerTempFile(uri: string): void {
  registerTempFiles([uri]);
}

/**
 * Atomically re-key a registered temp file from `previousUri` to `nextUri`,
 * refreshing `createdAt`. Used after a completed download is moved from its
 * `.part-` attempt name onto its destination name: the old entry would
 * otherwise linger until the TTL reaper deleted a file that no longer exists.
 * A destination that is already tracked is refreshed rather than duplicated.
 * Observers learn that `previousUri` is gone so owning caches can release
 * their liveness marks. Persists at most once.
 */
export function replaceTempFile(previousUri: string, nextUri: string): void {
  const current = loadEntries();
  const now = Date.now();
  if (previousUri === nextUri) {
    current.set(nextUri, now);
    schedulePersist();
    return;
  }
  current.delete(previousUri);
  current.set(nextUri, now);
  schedulePersist();
  notifyTempFileDeleted(previousUri);
}

/**
 * Delete registered temp files. `all: true` deletes every registered file;
 * the default deletes only files older than `TEMP_FILE_TTL_MS`. Missing
 * files are skipped. Never throws.
 */
export function reapTempFiles({ all = false }: { all?: boolean } = {}): void {
  const current = loadEntries();
  const now = Date.now();
  let removed = false;
  for (const [uri, createdAt] of current) {
    const expired = all || now - createdAt > TEMP_FILE_TTL_MS;
    if (expired) {
      current.delete(uri);
      removed = true;
      deleteRegisteredFile(uri);
    }
  }
  if (!removed) {
    // Nothing expired. Skipping the write keeps every cold start and every
    // foreground from rewriting the registry with identical content.
    return;
  }
  schedulePersist();
}

/** Test-only: wipe the in-memory registry between cases. */
export function __resetTempFileRegistryForTests(): void {
  generation += 1;
  entries = null;
  dirty = false;
  scheduled = false;
  writing = false;
}
