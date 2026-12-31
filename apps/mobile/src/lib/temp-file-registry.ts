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

/**
 * Persistence writer phases. At most one async write runs at a time; a
 * mutation during a write records a single follow-up for the latest entries.
 */
type RegistryWriter =
  | { status: 'idle' }
  | { status: 'scheduled'; token: number }
  | { status: 'writing'; pending: boolean; synced: boolean };

let writer: RegistryWriter = { status: 'idle' };
/** Identifies the currently scheduled microtask so a superseded one is ignored. */
let scheduleToken = 0;
/** Incremented by test resets so stale microtasks/writes are ignored. */
let generation = 0;
/** Incremented on every mutation so an in-flight write can detect stale payloads. */
let revision = 0;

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

function writeSnapshotSync(): boolean {
  try {
    registryFile().writeSync(serializeEntries(entries ?? new Map<string, number>()));
    return true;
  } catch {
    // Best-effort: failures leave the in-memory map authoritative.
    return false;
  }
}

function completeFlush(flushGeneration: number, flushRevision: number): void {
  if (flushGeneration !== generation || writer.status !== 'writing') {
    return;
  }
  const { pending, synced } = writer;
  writer = { status: 'idle' };
  if (synced) {
    // A synchronous flush committed newer entries while this async write was
    // in flight. If the async write carried an older snapshot, restore the
    // latest one now so it cannot overwrite the newer state on disk.
    if (flushRevision !== revision && !writeSnapshotSync()) {
      // Restoring failed; flush the latest snapshot again so the stale async
      // payload cannot remain the last write on disk.
      startFlush();
    }
    return;
  }
  if (pending) {
    startFlush();
  }
}

function startFlush(): void {
  writer = { status: 'writing', pending: false, synced: false };
  const flushGeneration = generation;
  const flushRevision = revision;
  let payload = '';
  try {
    payload = serializeEntries(entries ?? new Map<string, number>());
  } catch {
    writer = { status: 'idle' };
    return;
  }
  void (async () => {
    try {
      await registryFile().write(payload);
    } catch {
      // Best-effort: failures leave the in-memory map authoritative.
    } finally {
      completeFlush(flushGeneration, flushRevision);
    }
  })();
}

function schedulePersist(): void {
  revision += 1;
  if (writer.status === 'writing') {
    if (!writer.pending) {
      writer = { ...writer, pending: true };
    }
    return;
  }
  if (writer.status === 'scheduled') {
    return;
  }
  scheduleToken += 1;
  const token = scheduleToken;
  writer = { status: 'scheduled', token };
  const scheduledGeneration = generation;
  queueMicrotask(() => {
    if (scheduledGeneration !== generation) {
      return;
    }
    if (writer.status !== 'scheduled' || writer.token !== token) {
      return;
    }
    startFlush();
  });
}

/**
 * Persist any deferred registration immediately. Called when the app leaves
 * the foreground (or on sign-out) so a registered temp file reaches disk
 * before the OS may suspend the process. A scheduled write is committed
 * synchronously. If an async write is already in flight, commit the current
 * snapshot synchronously too and mark the writer so the older in-flight write
 * cannot leave its stale payload on disk when it settles.
 */
export function flushTempFileRegistry(): void {
  if (writer.status === 'idle') {
    return;
  }
  if (writer.status === 'scheduled') {
    writer = { status: 'idle' };
    writeSnapshotSync();
    return;
  }
  if (writeSnapshotSync()) {
    writer = { ...writer, pending: false, synced: true };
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

/** Whether `uri` is currently owned by the temp-file reaper. */
export function isTempFileRegistered(uri: string): boolean {
  return loadEntries().has(uri);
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
  if (all) {
    // Sign-out and account switches reap everything; commit the empty registry
    // before the process can be suspended so the next launch cannot resurrect
    // stale entries.
    flushTempFileRegistry();
  }
}

/** Test-only: wipe the in-memory registry between cases. */
export function __resetTempFileRegistryForTests(): void {
  generation += 1;
  revision = 0;
  entries = null;
  writer = { status: 'idle' };
}
