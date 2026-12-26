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

type TempFileEntry = z.infer<typeof tempFileEntrySchema>;

/** In-memory registry, lazily loaded from disk on first use. */
let entries: TempFileEntry[] | null = null;

function registryFile(): File {
  return new File(Paths.cache, REGISTRY_FILENAME);
}

function loadEntries(): TempFileEntry[] {
  if (entries !== null) {
    return entries;
  }
  try {
    const file = registryFile();
    if (file.exists) {
      const parsed = registrySchema.safeParse(JSON.parse(file.textSync()));
      entries = parsed.success ? parsed.data : [];
      return entries;
    }
  } catch {
    // A missing, corrupt, or unreadable registry starts empty. Never throws.
  }
  entries = [];
  return entries;
}

function persistEntries(): void {
  try {
    registryFile().writeSync(JSON.stringify(entries ?? []));
  } catch {
    // Best-effort: the in-memory list stays authoritative for this session.
  }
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
 * are a no-op; all non-empty batches persist at most once.
 */
export function registerTempFiles(uris: readonly string[]): void {
  if (uris.length === 0) {
    return;
  }
  const current = loadEntries();
  const now = Date.now();
  if (uris.length === 1) {
    const uri = uris[0] as string;
    const existing = current.find(entry => entry.uri === uri);
    if (existing) {
      existing.createdAt = now;
    } else {
      current.push({ uri, createdAt: now });
    }
    persistEntries();
    return;
  }
  const byUri = new Map(current.map(entry => [entry.uri, entry]));
  for (const uri of uris) {
    const existing = byUri.get(uri);
    if (existing) {
      existing.createdAt = now;
    } else {
      const entry = { uri, createdAt: now };
      current.push(entry);
      byUri.set(uri, entry);
    }
  }
  persistEntries();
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
    const existing = current.find(entry => entry.uri === nextUri);
    if (existing) {
      existing.createdAt = now;
    } else {
      current.push({ uri: nextUri, createdAt: now });
    }
    persistEntries();
    return;
  }
  const previousIndex = current.findIndex(entry => entry.uri === previousUri);
  const nextIndex = current.findIndex(entry => entry.uri === nextUri);
  const previous = current[previousIndex];
  const next = current[nextIndex];
  if (previous) {
    if (next) {
      next.createdAt = now;
      current.splice(previousIndex, 1);
    } else {
      previous.uri = nextUri;
      previous.createdAt = now;
    }
  } else if (next) {
    next.createdAt = now;
  } else {
    current.push({ uri: nextUri, createdAt: now });
  }
  persistEntries();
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
  const remaining: TempFileEntry[] = [];
  for (const entry of current) {
    const expired = all || now - entry.createdAt > TEMP_FILE_TTL_MS;
    if (expired) {
      deleteRegisteredFile(entry.uri);
    } else {
      remaining.push(entry);
    }
  }
  if (remaining.length === current.length) {
    // Nothing expired. Skipping the write keeps every cold start and every
    // foreground from rewriting the registry with identical content.
    return;
  }
  entries = remaining;
  persistEntries();
}

/** Test-only: wipe the in-memory registry between cases. */
export function __resetTempFileRegistryForTests(): void {
  entries = null;
}
