/* eslint-disable max-lines -- cache state, filename derivation, queued probe draining, legacy-file validation, and reset fencing share one module so generation checks stay in one place */
/* eslint-disable no-bitwise, unicorn/prefer-code-point -- the attachment filename suffix is a stable 32-bit digest over UTF-16 code units */
import { Directory, File, Paths } from 'expo-file-system';
import { useCallback, useSyncExternalStore } from 'react';

import { base64DecodedByteLength, stripDataUrlBase64Prefix } from '@/lib/base64-data-url';
import { getSafeCacheFilename } from '@/lib/share-remote-file';
import { truncateUtf8, utf8ByteLength } from '@/lib/utf8-utils';

import { createPartSubscriptions } from './part-subscriptions';
import { getToolAttachmentCacheKey, type ToolAttachmentIdentity } from './tool-card-attachments';

const CACHE_DIR_NAME = 'tool-card-images';

/** The largest attachment written to disk: 25 MiB, the cap a remote share has. */
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** What the attachments cached by one process may take together. */
const MAX_CACHE_BYTES = 200 * 1024 * 1024;
export const MAX_CACHED_ATTACHMENTS = 300;

/**
 * Single per-attachment lifecycle entry: `pending` while writing, `ready` once
 * a file is published (URI, dedupe mark, and LRU position derive from it), or
 * `failed` until a reset. Iteration order is least-recently-used first.
 */
type AttachmentState =
  | { status: 'pending' }
  | { status: 'ready'; file: File; bytes: number }
  | { status: 'failed' };

const attachmentStates = new Map<string, AttachmentState>();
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
  cacheKey: string;
  partId: string;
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
 * The external-store snapshot of one attachment, encoded as a string so React
 * can compare two reads by value: `''` when nothing is cached, `'pending'`
 * while a write is in flight, and `'u:<uri>'` once a URI is recorded. It
 * carries every value the cards render, so a subscriber re-renders on a landed
 * URI and on a pending write turning into a failure, and is never woken by
 * another attachment.
 */
const SNAPSHOT_NONE = '';
const SNAPSHOT_PENDING = 'pending';
const SNAPSHOT_URI_PREFIX = 'u:';

function snapshotForAttachment(cacheKey: string): string {
  const state = attachmentStates.get(cacheKey);
  if (state?.status === 'ready') {
    return `${SNAPSHOT_URI_PREFIX}${state.file.uri}`;
  }
  return state?.status === 'pending' ? SNAPSHOT_PENDING : SNAPSHOT_NONE;
}

/** Wake the subscribers of one attachment whose state changed. */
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
  attachmentStates.delete(cacheKey);
  attachmentStates.set(cacheKey, { status: 'ready', file, bytes });
  let readyCount = 0;
  let readyBytes = 0;
  for (const state of attachmentStates.values()) {
    if (state.status === 'ready') {
      readyCount += 1;
      readyBytes += state.bytes;
    }
  }
  if (readyCount <= MAX_CACHED_ATTACHMENTS && readyBytes <= MAX_CACHE_BYTES) {
    return;
  }
  const evicted: string[] = [];
  for (const [oldKey, old] of attachmentStates) {
    if (readyCount <= MAX_CACHED_ATTACHMENTS && readyBytes <= MAX_CACHE_BYTES) {
      break;
    }
    if (old.status === 'ready') {
      attachmentStates.delete(oldKey);
      readyCount -= 1;
      readyBytes -= old.bytes;
      bestEffortDelete(old.file);
      evicted.push(oldKey);
    }
  }
  for (const oldKey of evicted) {
    emitChange(oldKey);
  }
}

/** Move an attachment a card just mounted for to the recently used end. */
function touchCachedFile(cacheKey: string): void {
  const state = attachmentStates.get(cacheKey);
  if (state?.status === 'ready') {
    attachmentStates.delete(cacheKey);
    attachmentStates.set(cacheKey, state);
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

/** Stable short suffix so distinct attachment identities get distinct files. */
function attachmentFilenameSuffix(mime: string, filename?: string): string {
  const input = `${mime}\u0000${filename ?? ''}`;
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36).padStart(7, '0');
}

function cacheFilenameForAttachment(partId: string, mime: string, filename?: string): string {
  const id = `${partId}-${attachmentFilenameSuffix(mime, filename)}`;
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
 * Never throws. First attachment wins for a multi-attachment part (no tool
 * emits multi-attachment parts today; documented, not handled specially beyond
 * the part-id Set which also covers that case).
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
 * Each attachment identity (part id + MIME + filename) owns its own cache
 * entry, pending mark, failure latch, file name, and subscribers, so distinct
 * attachments on one tool part never overwrite or block each other. Repeated
 * passes for the same attachment are deduplicated while any entry exists.
 *
 * The cache filename is derived via `getSafeCacheFilename` with an
 * identity-derived suffix: non-image attachments keep their filename and
 * filename-less images keep the `<partId>-<suffix>.<extension>` shape.
 *
 * An attachment past {@link MAX_ATTACHMENT_BYTES} is never written, and the
 * least recently used files go once the cache passes its own caps, so a session
 * cannot fill the device.
 */
export function cacheToolAttachment(
  partId: string,
  { mime, dataUrl, filename }: Readonly<{ mime: string; dataUrl: string; filename?: string }>
): void {
  const cacheKey = getToolAttachmentCacheKey(partId, { mime, filename });
  // Any entry (pending, ready, or failed) locks this attachment identity out
  // until a reset.
  if (attachmentStates.has(cacheKey)) {
    return;
  }

  const payload = stripDataUrlBase64Prefix(dataUrl, mime);
  if (payload === undefined || payload.length === 0) {
    return;
  }
  const expectedBytes = base64DecodedByteLength(payload);
  if (expectedBytes > MAX_ATTACHMENT_BYTES) {
    return;
  }

  // Mark synchronously so a live-stream pass and a history-replay pass cannot
  // double-write the same attachment.
  const generation = cacheGeneration;
  attachmentStates.set(cacheKey, { status: 'pending' });
  emitChange(cacheKey);
  probeQueue.push({
    cacheKey,
    partId,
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
  const { cacheKey, partId, mime, filename, payload, expectedBytes, generation } = job;
  void (async () => {
    if (generation !== cacheGeneration) {
      return;
    }
    let tempFile: File | undefined = undefined;
    try {
      const finalName = cacheFilenameForAttachment(partId, mime, filename);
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
      attachmentStates.set(cacheKey, { status: 'failed' });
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
  partId: string,
  identity: ToolAttachmentIdentity
): string | undefined {
  const state = attachmentStates.get(getToolAttachmentCacheKey(partId, identity));
  return state?.status === 'ready' ? state.file.uri : undefined;
}

/** True while the attachment's body is being written and no URI is recorded yet. */
export function isToolCardImagePending(partId: string, identity: ToolAttachmentIdentity): boolean {
  return attachmentStates.get(getToolAttachmentCacheKey(partId, identity))?.status === 'pending';
}

/**
 * Reactive lookup of a cached tool-card attachment URI.
 * Returns `undefined` until a successful write (or a pre-existing file) is
 * recorded for the attachment identity. Each hook subscribes to its own
 * attachment, so a change to one attachment's state re-renders only the cards
 * mounted for that attachment.
 *
 * The snapshot is the URI itself, never a counter that a reader turns into a
 * map lookup afterwards: the app compiles this module with the React Compiler,
 * which caches an `attachmentStates.get(cacheKey)` expression inside the hook on
 * `cacheKey` alone. It does not know that expression depends on the external
 * store, so a read beside the subscription returns the value from the first
 * render forever and a card mounted before its write lands never shows the
 * image.
 */
export function useToolCardImageUri(
  partId: string | undefined,
  identity: ToolAttachmentIdentity | undefined,
  enabled = true
): string | undefined {
  const cacheKey =
    partId !== undefined && identity !== undefined
      ? getToolAttachmentCacheKey(partId, identity)
      : undefined;
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!enabled || cacheKey === undefined) {
        return () => undefined;
      }
      touchCachedFile(cacheKey);
      return subscriptions.subscribe(cacheKey, listener);
    },
    [cacheKey, enabled]
  );
  const getSnapshot = useCallback(
    () => (enabled && cacheKey !== undefined ? snapshotForAttachment(cacheKey) : SNAPSHOT_NONE),
    [cacheKey, enabled]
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
  attachmentStates.clear();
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
  attachmentStates.clear();
  cacheDirectory = undefined;
  directoryPromise = undefined;
  leftoversChecked = false;
  subscriptions.notifyAll();
}
