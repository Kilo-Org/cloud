/* eslint-disable max-lines -- cache state, filename derivation, queued probe draining, legacy-file validation, and reset fencing share one module so generation checks stay in one place */
import { Directory, File, Paths } from 'expo-file-system';
import { useCallback, useSyncExternalStore } from 'react';

import { base64DecodedByteLength, stripDataUrlBase64Prefix } from '@/lib/base64-data-url';
import { getSafeCacheFilename, SHARE_DOWNLOAD_MAX_BYTES } from '@/lib/share-remote-file';
import { truncateUtf8, utf8ByteLength } from '@/lib/utf8-utils';

import { createPartSubscriptions } from './part-subscriptions';

const CACHE_DIR_NAME = 'tool-card-images';

/** What the attachments cached by one process may take together. */
const MAX_CACHE_BYTES = 200 * 1024 * 1024;
export const MAX_CACHED_ATTACHMENTS = 300;

export type ToolAttachmentKind = 'image' | 'file';

/** Which cache bucket an attachment belongs to, derived from its MIME type. */
export function toolAttachmentKindForMime(mime: string): ToolAttachmentKind {
  return mime.startsWith('image/') ? 'image' : 'file';
}

/**
 * Encode the in-memory cache and subscription key for one attachment. The
 * tuple is session-, part-, and kind-scoped so distinct sessions, mixed-type
 * parts, delimiter-bearing ids, and long ids can never collide.
 */
export function toolAttachmentCacheKey(
  sessionId: string,
  partId: string,
  kind: ToolAttachmentKind
): string {
  return JSON.stringify([kind, sessionId, partId]);
}

/** A usable session scope is a non-empty string; anything else fails closed. */
function hasSessionScope(sessionId: string | null | undefined): sessionId is string {
  return sessionId !== null && sessionId !== undefined && sessionId.length > 0;
}

/**
 * Single per-part lifecycle entry: `pending` while writing, `ready` once a
 * file is published (URI, dedupe mark, and LRU position derive from it), or
 * `failed` until a reset. Iteration order is least-recently-used first.
 */
type PartState =
  | { status: 'pending' }
  | { status: 'ready'; file: File; bytes: number }
  | { status: 'failed' };

const partStates = new Map<string, PartState>();
const subscriptions = createPartSubscriptions();
/** Bumped by every reset; a write that started before a reset mutates nothing
 *  into the next generation — no URI, no pending or dedupe marks, no failure
 *  latch. */
let cacheGeneration = 0;

let cacheDirectory: Directory | undefined = undefined;
/** The in-flight directory preparation shared by probes of one generation. */
let directoryPromise: Promise<Directory> | undefined = undefined;
/** Whether this process has looked for files an earlier one left behind. */
let leftoversChecked = false;

/** How many attachment probes start per event-loop turn. */
const PROBE_BATCH_SIZE = 8;
/** How many leftover directory entries are sized before yielding. */
const LEFTOVER_SCAN_CHUNK_SIZE = 64;

type ProbeJob = {
  sessionId: string;
  partId: string;
  kind: ToolAttachmentKind;
  mime: string;
  filename?: string;
  payload: string;
  expectedBytes: number;
  generation: number;
};

/** Queued probes, drained FIFO in bounded batches off the caller's turn. */
const probeQueue: ProbeJob[] = [];
let drainTimer: ReturnType<typeof setTimeout> | undefined = undefined;

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, 0);
  });
}

function scheduleProbeDrain(): void {
  if (drainTimer !== undefined) {
    return;
  }
  drainTimer = setTimeout(() => {
    drainTimer = undefined;
    drainProbeQueue();
  }, 0);
}

/**
 * Resume draining once the in-flight directory preparation settles. Awaiting
 * the preparation instead of polling with timers means a slow leftover scan
 * neither piles queued jobs up behind it nor leaves the queue stalled after it.
 */
async function resumeDrainWhenDirectoryReady(generation: number): Promise<void> {
  const pending = directoryPromise;
  if (pending === undefined) {
    scheduleProbeDrain();
    return;
  }
  try {
    await pending;
  } catch {
    // The probe that awaited the preparation latches its own part; draining
    // still resumes so the next queued part can retry the directory.
  }
  if (generation === cacheGeneration) {
    scheduleProbeDrain();
  }
}

function drainProbeQueue(): void {
  // Only one probe may await directory preparation at a time. Sharing a
  // rejected preparation would latch every part in the batch, and parking a
  // batch behind a multi-chunk leftover scan makes them all resume their
  // synchronous probes together in one microtask flush.
  if (cacheDirectory === undefined && directoryPromise !== undefined) {
    void resumeDrainWhenDirectoryReady(cacheGeneration);
    return;
  }
  let started = 0;
  while (started < PROBE_BATCH_SIZE && probeQueue.length > 0) {
    const job = probeQueue.shift();
    if (!job) {
      break;
    }
    if (job.generation === cacheGeneration) {
      started += 1;
      startAttachmentProbe(job);
      if (cacheDirectory === undefined && directoryPromise !== undefined) {
        break;
      }
    }
  }
  if (probeQueue.length > 0) {
    if (cacheDirectory === undefined && directoryPromise !== undefined) {
      void resumeDrainWhenDirectoryReady(cacheGeneration);
    } else {
      scheduleProbeDrain();
    }
  }
}

/**
 * The external-store snapshot of one part, encoded as a string so React can
 * compare two reads by value: `''` when nothing is cached, `'pending'` while a
 * write is in flight, and `'u:<uri>'` once a URI is recorded. It carries every
 * value the cards render, so a subscriber re-renders on a landed URI and on a
 * pending write turning into a failure, and is never woken by another part.
 */
const SNAPSHOT_NONE = '';
const SNAPSHOT_PENDING = 'pending';
const SNAPSHOT_URI_PREFIX = 'u:';

function snapshotForPart(cacheKey: string): string {
  const state = partStates.get(cacheKey);
  if (state?.status === 'ready') {
    return `${SNAPSHOT_URI_PREFIX}${state.file.uri}`;
  }
  return state?.status === 'pending' ? SNAPSHOT_PENDING : SNAPSHOT_NONE;
}

/** Wake the subscribers of one cache entry whose state changed. */
function emitChange(cacheKey: string): void {
  subscriptions.notify(cacheKey);
}

async function ensureCacheDirectory(generation: number): Promise<Directory> {
  if (cacheDirectory) {
    return cacheDirectory;
  }
  if (directoryPromise) {
    return directoryPromise;
  }
  const promise = prepareCacheDirectory(generation);
  directoryPromise = promise;
  try {
    const directory = await promise;
    if (directoryPromise === promise) {
      directoryPromise = undefined;
    }
    return directory;
  } catch (error) {
    if (directoryPromise === promise) {
      directoryPromise = undefined;
    }
    throw error;
  }
}

async function prepareCacheDirectory(generation: number): Promise<Directory> {
  const directory = new Directory(Paths.cache, CACHE_DIR_NAME);
  directory.create({ idempotent: true, intermediates: true });
  // Once, before the first write: a later sweep would take this process's files.
  if (!leftoversChecked) {
    leftoversChecked = true;
    await dropOversizedLeftovers(directory, generation);
  }
  // Assign only after create() returns: a directory whose creation threw must
  // not be memoized, or every later attachment would inherit the failure.
  if (generation === cacheGeneration) {
    cacheDirectory = directory;
  }
  return directory;
}

/**
 * Files from an earlier process are reused by name but not counted by this one,
 * so a directory already past the file-count or byte cap starts over.
 */
async function dropOversizedLeftovers(directory: Directory, generation: number): Promise<void> {
  try {
    const entries = directory.list();
    const scanChunk = async (start: number, bytes: number, count: number): Promise<void> => {
      const end = Math.min(start + LEFTOVER_SCAN_CHUNK_SIZE, entries.length);
      let chunkBytes = bytes;
      let chunkCount = count;
      for (let index = start; index < end; index += 1) {
        const entry = entries[index];
        if (entry instanceof File) {
          chunkBytes += entry.size;
          chunkCount += 1;
        }
        if (chunkCount > MAX_CACHED_ATTACHMENTS || chunkBytes > MAX_CACHE_BYTES) {
          if (generation !== cacheGeneration) {
            return;
          }
          directory.delete();
          directory.create({ idempotent: true, intermediates: true });
          return;
        }
      }
      if (end < entries.length && generation === cacheGeneration) {
        await yieldToEventLoop();
        if (generation !== cacheGeneration) {
          return;
        }
        await scanChunk(end, chunkBytes, chunkCount);
      }
    };
    await scanChunk(0, 0, 0);
  } catch {
    // Best-effort cache hygiene; the caller's own write reports a real failure.
  }
}

/** Record one ready file and evict least-recently-used ones past the caps. */
function recordCachedFile(cacheKey: string, file: File, bytes: number): void {
  partStates.delete(cacheKey);
  partStates.set(cacheKey, { status: 'ready', file, bytes });
  let readyCount = 0;
  let readyBytes = 0;
  for (const state of partStates.values()) {
    if (state.status === 'ready') {
      readyCount += 1;
      readyBytes += state.bytes;
    }
  }
  if (readyCount <= MAX_CACHED_ATTACHMENTS && readyBytes <= MAX_CACHE_BYTES) {
    return;
  }
  const evicted: string[] = [];
  for (const [oldId, old] of partStates) {
    if (readyCount <= MAX_CACHED_ATTACHMENTS && readyBytes <= MAX_CACHE_BYTES) {
      break;
    }
    if (old.status === 'ready') {
      partStates.delete(oldId);
      readyCount -= 1;
      readyBytes -= old.bytes;
      bestEffortDelete(old.file);
      evicted.push(oldId);
    }
  }
  for (const oldId of evicted) {
    emitChange(oldId);
  }
}

/** Move a part a card just mounted for to the recently used end. */
function touchCachedFile(cacheKey: string): void {
  const state = partStates.get(cacheKey);
  if (state?.status === 'ready') {
    partStates.delete(cacheKey);
    partStates.set(cacheKey, state);
  }
}

/**
 * Map any MIME type to a file extension.
 * `image/jpeg` → `jpg`; `application/pdf` → `pdf`; `text/plain` → `txt`.
 * Falls back to `bin` when the MIME has no slash or an empty subtype.
 */
export function extensionForMime(mime: string): string {
  const slashIdx = mime.indexOf('/');
  if (slashIdx === -1) {
    return 'bin';
  }
  const subtype = mime.slice(slashIdx + 1).toLowerCase();
  if (subtype === 'jpeg') {
    return 'jpg';
  }
  return subtype.length > 0 ? subtype : 'bin';
}

/**
 * Map an image mime to a file extension.
 * `image/jpeg` → `jpg`; other `image/*` subtypes use the subtype as-is.
 */
export function extensionForImageMime(mime: string): string {
  return extensionForMime(mime);
}

/** Marker inserted before the extension so `getSafeCacheFilename`-processed
 *  filenames can be restored to legacy `<partId>.<extension>` naming. */
const DOT_MARKER = '_DOT_';

function cacheFilenameForAttachment({
  sessionId,
  partId,
  kind,
  mime,
  filename,
}: Readonly<{
  sessionId: string;
  partId: string;
  kind: ToolAttachmentKind;
  mime: string;
  filename?: string;
}>): string {
  // Scope the on-disk name to the owning session and kind so distinct
  // sessions and mixed-type parts never publish, reuse, or evict the same file.
  const id = toolAttachmentCacheKey(sessionId, partId, kind);
  if (filename) {
    return getSafeCacheFilename({ id, filename });
  }
  const safe = getSafeCacheFilename({
    id,
    filename: `${DOT_MARKER}${extensionForMime(mime)}`,
  });
  const pattern = DOT_MARKER.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  return safe.replace(new RegExp(`-${pattern}(?!.*-${pattern})`), '.');
}

/** Per-attempt suffix for the temp sibling the body is written into before the
 *  move; the counter keeps concurrent attempts of one part from colliding. */
let tempWriteCounter = 0;

/**
 * Build a unique `<final>.tmp-<n>` sibling name. The 5-byte suffix and the
 * counter that arrives during this process lifetime fit inside the 255-byte
 * filename budget the sanitized names are already subject to: when the final
 * name is near the cap, the counter tail is dropped from it again rather than
 * extending past it.
 */
function tempFilenameFor(finalName: string): string {
  tempWriteCounter += 1;
  const suffix = `.tmp-${tempWriteCounter}`;
  const budget = 247;
  const finalBytes = utf8ByteLength(finalName);
  if (finalBytes + suffix.length <= budget) {
    return finalName + suffix;
  }
  const finalStem = truncateUtf8(finalName, budget - suffix.length);
  return finalStem + suffix;
}

/**
 * Fire-and-forget sink for completed tool-part attachments.
 * Never throws. First attachment of a given kind wins for a multi-attachment
 * part; image and non-image attachments on the same part id are cached
 * independently under their own kind-keyed entries.
 *
 * The part id is marked synchronously so a live-stream pass and a history-replay
 * pass cannot double-write it, and the card renders a loading surface while the
 * body is written. The synchronous filesystem probes (directory create, leftover
 * scan, exists check, size check) run off the caller's turn: probes are queued
 * FIFO and drained in bounded batches, yielding to the event loop between
 * batches, so a burst of attachments cannot stall rendering or stream
 * processing. The base64 decode and the disk write hand off to the native
 * file-system thread via `await file.write(...)`, and each attachment's write
 * and move continue concurrently without blocking later queued probes.
 *
 * The body is written to a `<final>.tmp-<n>` sibling and moved onto the final
 * name only after the write resolves, so a partial or interrupted write never
 * leaves a file under the final name. A file under the final name is reused
 * only when its size equals the decoded payload size: a truncated file from an
 * interrupted or legacy write (an older version wrote straight at the final
 * name) is rewritten rather than served. A failed attempt latches the part id:
 * no further writes run for it until `clearToolCardImageCache` (sign-out) or a
 * test reset, so a corrupt environment does not turn a long transcript into a
 * retry storm; a stale attempt still deletes its own temp sibling before
 * withdrawing, so no leftover `<final>.tmp-<n>` file outlives a reset. The URI
 * is recorded when the move resolves.
 *
 * The on-disk filename is derived via `getSafeCacheFilename` from the
 * session-scoped `[kind, sessionId, partId]` tuple, so distinct sessions and
 * mixed-type parts never publish, overwrite, or reuse one another's files or
 * unscoped legacy files, even for long or delimiter-bearing ids.
 *
 * An attachment past {@link SHARE_DOWNLOAD_MAX_BYTES} is never written, and the
 * least recently used files go once the cache passes its own caps, so a session
 * cannot fill the device.
 */
export function cacheToolAttachment(
  sessionId: string | null | undefined,
  partId: string,
  { mime, dataUrl, filename }: Readonly<{ mime: string; dataUrl: string; filename?: string }>
): void {
  if (!hasSessionScope(sessionId)) {
    return;
  }
  const kind = toolAttachmentKindForMime(mime);
  const cacheKey = toolAttachmentCacheKey(sessionId, partId, kind);
  // Any entry (pending, ready, or failed) locks this attachment kind out until
  // a reset.
  if (partStates.has(cacheKey)) {
    return;
  }

  const payload = stripDataUrlBase64Prefix(dataUrl, mime);
  if (payload === undefined || payload.length === 0) {
    return;
  }
  const expectedBytes = base64DecodedByteLength(payload);
  if (expectedBytes > SHARE_DOWNLOAD_MAX_BYTES) {
    return;
  }

  // Mark synchronously so a live-stream pass and a history-replay pass cannot
  // double-write the same attachment.
  const generation = cacheGeneration;
  partStates.set(cacheKey, { status: 'pending' });
  emitChange(cacheKey);
  probeQueue.push({
    sessionId,
    partId,
    kind,
    mime,
    filename,
    payload,
    expectedBytes,
    generation,
  });
  scheduleProbeDrain();
}

/** Start the filesystem probe for one queued attachment on a yields-bounded turn. */
function startAttachmentProbe(job: ProbeJob): void {
  const { sessionId, partId, kind, mime, filename, payload, expectedBytes, generation } = job;
  const cacheKey = toolAttachmentCacheKey(sessionId, partId, kind);
  void (async () => {
    if (generation !== cacheGeneration) {
      return;
    }
    let tempFile: File | undefined = undefined;
    try {
      const finalName = cacheFilenameForAttachment({ sessionId, partId, kind, mime, filename });
      const directory = await ensureCacheDirectory(generation);
      if (generation !== cacheGeneration) {
        return;
      }
      // A file counts as cached only when its body is the whole payload: an
      // interrupted legacy write, or a file left by an older version that wrote
      // straight at the final name, is truncated and must be rewritten instead
      // of published.
      const file = new File(directory, finalName);
      if (!file.exists || file.size !== expectedBytes) {
        tempFile = new File(directory, tempFilenameFor(finalName));
        await tempFile.write(payload, { encoding: 'base64' });
        if (generation !== cacheGeneration) {
          // The cache was reset while the write ran; this attempt owns nothing
          // anymore, so it publishes no state — not even the on-disk move —
          // into the new generation. The marks it left behind were dropped by
          // the reset itself, and its own temp sibling is cleaned up so no
          // `<final>.tmp-<n>` body outlives the reset.
          bestEffortDelete(tempFile);
          return;
        }
        await tempFile.move(file, { overwrite: true });
      }
      if (generation !== cacheGeneration) {
        // The reuse path (no awaits) can never see this; the move path rechecks
        // because the reset may have run while the move was in flight.
        return;
      }
      // A ready entry carries the dedupe mark, the file, and its URI.
      recordCachedFile(cacheKey, file, expectedBytes);
      emitChange(cacheKey);
    } catch {
      // A failed attempt latches the part id: the next pass performs no
      // file-system work for it until a reset clears the latch. The temp
      // sibling is deleted best-effort in every generation: it belongs to this
      // attempt alone (its name carries a per-attempt counter), and a reset may
      // already have deleted the directory that held it, which the helper
      // swallows.
      if (tempFile) {
        bestEffortDelete(tempFile);
      }
      if (generation !== cacheGeneration) {
        // The cache was reset while the write ran; this attempt publishes
        // nothing into the new generation — no latch, no pending mark, no URI.
        return;
      }
      // Drop the memoized handle: it can outlive a directory that was removed
      // after it was created (the system evicts the cache, or the user clears
      // app storage), so a later attempt would keep failing against a stale
      // handle. `create` is called with `idempotent: true`, so recreating the
      // directory on the next attempt costs nothing.
      cacheDirectory = undefined;
      partStates.set(cacheKey, { status: 'failed' });
      emitChange(cacheKey);
    }
  })();
}

/** Delete a temp file without letting the cleanup failure shadow the original
 *  write failure. */
function bestEffortDelete(file: File): void {
  try {
    file.delete();
  } catch {
    // The temp name carries a per-attempt counter, so a leftover file cannot
    // collide with a later attempt's temp name nor be mistaken for a final one.
  }
}

/** Synchronous lookup used by the hook and by tests. */
export function getToolCardImageUri(
  sessionId: string | null | undefined,
  partId: string,
  kind: ToolAttachmentKind = 'image'
): string | undefined {
  if (!hasSessionScope(sessionId)) {
    return undefined;
  }
  const state = partStates.get(toolAttachmentCacheKey(sessionId, partId, kind));
  return state?.status === 'ready' ? state.file.uri : undefined;
}

/** True while the body is being written and no URI is recorded yet. */
export function isToolCardImagePending(
  sessionId: string | null | undefined,
  partId: string,
  kind: ToolAttachmentKind = 'image'
): boolean {
  if (!hasSessionScope(sessionId)) {
    return false;
  }
  return partStates.get(toolAttachmentCacheKey(sessionId, partId, kind))?.status === 'pending';
}

/**
 * Reactive lookup of a cached tool-card attachment URI.
 * Returns `undefined` until a successful write (or a pre-existing file) is
 * recorded for `partId` and `kind`. Each hook subscribes to its own cache
 * entry, so a change to one attachment's state re-renders only the cards
 * mounted for that attachment.
 *
 * The snapshot is the URI itself, never a counter that a reader turns into a
 * map lookup afterwards: the app compiles this module with the React Compiler,
 * which caches a `partStates.get(cacheKey)` expression inside the hook on
 * `cacheKey` alone. It does not know that expression depends on the external
 * store, so a read beside the subscription returns the value from the first
 * render forever and a card mounted before its write lands never shows the
 * image.
 */
// eslint-disable-next-line max-params -- session scope, part identity, enabled and kind are independent cache inputs
export function useToolCardImageUri(
  sessionId: string | null | undefined,
  partId: string,
  enabled = true,
  kind: ToolAttachmentKind = 'image'
): string | undefined {
  const scoped = hasSessionScope(sessionId);
  const cacheKey = scoped ? toolAttachmentCacheKey(sessionId, partId, kind) : '';
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!scoped || !enabled) {
        return () => undefined;
      }
      touchCachedFile(cacheKey);
      return subscriptions.subscribe(cacheKey, listener);
    },
    [cacheKey, scoped, enabled]
  );
  const getSnapshot = useCallback(
    () => (scoped && enabled ? snapshotForPart(cacheKey) : SNAPSHOT_NONE),
    [cacheKey, scoped, enabled]
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return snapshot.startsWith(SNAPSHOT_URI_PREFIX)
    ? snapshot.slice(SNAPSHOT_URI_PREFIX.length)
    : undefined;
}

/**
 * Delete the on-disk cache directory (if present) and reset the in-memory
 * maps (and the failure latch) for sign-out or account switch. Best-effort: a
 * delete failure never throws. The modern file-system API only deletes
 * synchronously, so this runs on the teardown's own turn; queued probes are
 * dropped and any write still in flight sees the bumped generation and records
 * nothing into the next generation.
 */
export function clearToolCardImageCache(): void {
  try {
    const directory = new Directory(Paths.cache, CACHE_DIR_NAME);
    if (directory.exists) {
      directory.delete();
    }
  } catch {
    // Best-effort cache hygiene; ignore delete failures.
  }
  cacheGeneration += 1;
  if (drainTimer !== undefined) {
    clearTimeout(drainTimer);
    drainTimer = undefined;
  }
  probeQueue.length = 0;
  // `tempWriteCounter` stays process-monotonic: temp names are unique per
  // attempt, so a leftover temp can never collide with a later one.
  partStates.clear();
  cacheDirectory = undefined;
  directoryPromise = undefined;
  leftoversChecked = false;
  subscriptions.notifyAll();
}

/** Test-only: clear in-memory state between cases. */
export function __resetToolCardImageCacheForTests(): void {
  cacheGeneration += 1;
  if (drainTimer !== undefined) {
    clearTimeout(drainTimer);
    drainTimer = undefined;
  }
  probeQueue.length = 0;
  partStates.clear();
  cacheDirectory = undefined;
  directoryPromise = undefined;
  leftoversChecked = false;
  subscriptions.notifyAll();
}
