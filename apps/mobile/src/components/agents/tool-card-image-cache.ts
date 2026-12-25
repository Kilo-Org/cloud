/* eslint-disable max-lines -- cache state, filename derivation, queued probe draining, legacy-file validation, and reset fencing share one module so generation checks stay in one place */
import { Directory, File, Paths } from 'expo-file-system';
import { useCallback, useSyncExternalStore } from 'react';

import { getSafeCacheFilename } from '@/lib/share-remote-file';
import { truncateUtf8, utf8ByteLength } from '@/lib/utf8-utils';

import { createPartSubscriptions } from './part-subscriptions';

const CACHE_DIR_NAME = 'tool-card-images';

/** The largest attachment written to disk: 25 MiB, the cap a remote share has. */
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** What the attachments cached by one process may take together. */
const MAX_CACHE_BYTES = 200 * 1024 * 1024;
export const MAX_CACHED_ATTACHMENTS = 300;

/** part ids currently writing or already written this process lifetime */
const inFlightOrDone = new Set<string>();
/** part ids whose write attempt failed on this device and may not be
 *  re-attempted until the next cache reset clears the latch. */
const failedPartIds = new Set<string>();
/** part ids whose write is in flight; the card shows a loading surface instead
 *  of reporting the attachment unavailable. */
const pendingPartIds = new Set<string>();

/** Reactive map of partId → file:// URI, updated only after a successful write. */
const urisByPartId = new Map<string, string>();
/** The recorded files, least recently used first, with the bytes each one holds. */
const cachedFiles = new Map<string, { file: File; bytes: number }>();
let cachedBytes = 0;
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
 * The external-store snapshot of one part, encoded as a string so React can
 * compare two reads by value: `''` when nothing is cached, `'pending'` while a
 * write is in flight, and `'u:<uri>'` once a URI is recorded. It carries every
 * value the cards render, so a subscriber re-renders on a landed URI and on a
 * pending write turning into a failure, and is never woken by another part.
 */
const SNAPSHOT_NONE = '';
const SNAPSHOT_PENDING = 'pending';
const SNAPSHOT_URI_PREFIX = 'u:';

function snapshotForPart(partId: string): string {
  const uri = urisByPartId.get(partId);
  if (uri !== undefined) {
    return `${SNAPSHOT_URI_PREFIX}${uri}`;
  }
  return pendingPartIds.has(partId) ? SNAPSHOT_PENDING : SNAPSHOT_NONE;
}

/** Wake the subscribers of one part whose state changed. */
function emitChange(partId: string): void {
  subscriptions.notify(partId);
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
 * so a directory already past the cap starts over.
 */
async function dropOversizedLeftovers(directory: Directory, generation: number): Promise<void> {
  try {
    const entries = directory.list();
    const scanChunk = async (start: number, bytes: number): Promise<void> => {
      const end = Math.min(start + LEFTOVER_SCAN_CHUNK_SIZE, entries.length);
      let chunkBytes = bytes;
      for (let index = start; index < end; index += 1) {
        const entry = entries[index];
        if (entry instanceof File) {
          chunkBytes += entry.size;
        }
        if (chunkBytes > MAX_CACHE_BYTES) {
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
        await scanChunk(end, chunkBytes);
      }
    };
    await scanChunk(0, 0);
  } catch {
    // Best-effort cache hygiene; the caller's own write reports a real failure.
  }
}

/** Record one file and drop the least recently used ones past the cache's caps. */
function recordCachedFile(partId: string, file: File, bytes: number): void {
  cachedFiles.set(partId, { file, bytes });
  cachedBytes += bytes;
  for (const [oldId, old] of cachedFiles) {
    if (cachedFiles.size <= MAX_CACHED_ATTACHMENTS && cachedBytes <= MAX_CACHE_BYTES) {
      return;
    }
    cachedFiles.delete(oldId);
    cachedBytes -= old.bytes;
    urisByPartId.delete(oldId);
    // The part may be cached again when a later pass delivers its payload.
    inFlightOrDone.delete(oldId);
    bestEffortDelete(old.file);
    emitChange(oldId);
  }
}

/** Move a part a card just mounted for to the recently used end. */
function touchCachedFile(partId: string): void {
  const cached = cachedFiles.get(partId);
  if (cached !== undefined) {
    cachedFiles.delete(partId);
    cachedFiles.set(partId, cached);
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

/** Decoded byte count of a base64 payload, from its length and padding.
 *  `apps/mobile/src/lib/artifacts/artifact-crawl.ts` carries the same
 *  arithmetic; duplicated locally because importing that module would pull an
 *  unrelated heavy dependency into this import graph. */
export function base64DecodedByteLength(payload: string): number {
  let padding = 0;
  if (payload.endsWith('==')) {
    padding = 2;
  } else if (payload.endsWith('=')) {
    padding = 1;
  }
  return Math.floor((payload.length * 3) / 4) - padding;
}

/**
 * Strip the `data:<mime>;base64,` prefix from a data URL. Returns undefined
 * when the payload is not a base64 data URL for the given mime.
 */
export function stripDataUrlBase64Prefix(dataUrl: string, mime: string): string | undefined {
  const prefix = `data:${mime};base64,`;
  if (!dataUrl.startsWith(prefix)) {
    // Tolerant fallback: any data URL with a base64 payload.
    const generic = /^data:[^;]+;base64,/;
    const match = generic.exec(dataUrl);
    if (!match) {
      return undefined;
    }
    return dataUrl.slice(match[0].length);
  }
  return dataUrl.slice(prefix.length);
}

/** Marker inserted before the extension so `getSafeCacheFilename`-processed
 *  filenames can be restored to legacy `<partId>.<extension>` naming. */
const DOT_MARKER = '_DOT_';

function cacheFilenameForAttachment(partId: string, mime: string, filename?: string): string {
  if (filename) {
    return getSafeCacheFilename({ id: partId, filename });
  }
  const safe = getSafeCacheFilename({
    id: partId,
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
 * When `filename` is provided (non-image attachments), the cache filename is
 * derived via `getSafeCacheFilename`. When absent (images), the legacy
 * `partId.extensionForImageMime(mime)` naming is used. The partId→uri map and
 * first-wins dedupe are unchanged.
 *
 * An attachment past {@link MAX_ATTACHMENT_BYTES} is never written, and the
 * least recently used files go once the cache passes its own caps, so a session
 * cannot fill the device.
 */
export function cacheToolAttachment(
  partId: string,
  { mime, dataUrl, filename }: Readonly<{ mime: string; dataUrl: string; filename?: string }>
): void {
  if (failedPartIds.has(partId)) {
    return;
  }
  if (inFlightOrDone.has(partId)) {
    return;
  }
  // Mark synchronously so a live-stream pass and a history-replay pass cannot
  // double-write the same part.
  inFlightOrDone.add(partId);

  const payload = stripDataUrlBase64Prefix(dataUrl, mime);
  if (payload === undefined || payload.length === 0) {
    inFlightOrDone.delete(partId);
    return;
  }
  const expectedBytes = base64DecodedByteLength(payload);
  if (expectedBytes > MAX_ATTACHMENT_BYTES) {
    inFlightOrDone.delete(partId);
    return;
  }

  const generation = cacheGeneration;
  pendingPartIds.add(partId);
  emitChange(partId);
  probeQueue.push({ partId, mime, filename, payload, expectedBytes, generation });
  scheduleProbeDrain();
}

/** Start the filesystem probe for one queued attachment on a yields-bounded turn. */
function startAttachmentProbe(job: ProbeJob): void {
  const { partId, mime, filename, payload, expectedBytes, generation } = job;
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
      pendingPartIds.delete(partId);
      // The dedupe mark stays: a written part is never written again.
      urisByPartId.set(partId, file.uri);
      recordCachedFile(partId, file, expectedBytes);
      emitChange(partId);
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
      pendingPartIds.delete(partId);
      failedPartIds.add(partId);
      inFlightOrDone.delete(partId);
      emitChange(partId);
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

/**
 * Backward-compatible alias. Calls {@link cacheToolAttachment} without a
 * filename, using the legacy extension-based naming. Kept for existing
 * consumers that don't pass a filename (call sites that only handle images).
 *
 */
export function cacheToolCardImage(partId: string, mime: string, dataUrl: string): void {
  cacheToolAttachment(partId, { mime, dataUrl });
}

/** Synchronous lookup used by the hook and by tests. */
export function getToolCardImageUri(partId: string): string | undefined {
  return urisByPartId.get(partId);
}

/** True while the part's body is being written and no URI is recorded yet. */
export function isToolCardImagePending(partId: string): boolean {
  return pendingPartIds.has(partId);
}

/**
 * Reactive lookup of a cached tool-card image URI.
 * Returns `undefined` until a successful write (or a pre-existing file) is
 * recorded for `partId`. Each hook subscribes to its own part, so a change to
 * one attachment's state re-renders only the cards mounted for that part.
 *
 * The snapshot is the URI itself, never a counter that a reader turns into a
 * map lookup afterwards: the app compiles this module with the React Compiler,
 * which caches a `urisByPartId.get(partId)` expression inside the hook on
 * `partId` alone. It does not know that expression depends on the external
 * store, so a read beside the subscription returns the value from the first
 * render forever and a card mounted before its write lands never shows the
 * image.
 */
export function useToolCardImageUri(partId: string, enabled = true): string | undefined {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!enabled) {
        return () => undefined;
      }
      touchCachedFile(partId);
      return subscriptions.subscribe(partId, listener);
    },
    [partId, enabled]
  );
  const getSnapshot = useCallback(
    () => (enabled ? snapshotForPart(partId) : SNAPSHOT_NONE),
    [partId, enabled]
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
  inFlightOrDone.clear();
  pendingPartIds.clear();
  failedPartIds.clear();
  // `tempWriteCounter` stays process-monotonic: temp names are unique per
  // attempt, so a leftover temp can never collide with a later one.
  urisByPartId.clear();
  cachedFiles.clear();
  cachedBytes = 0;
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
  inFlightOrDone.clear();
  pendingPartIds.clear();
  failedPartIds.clear();
  urisByPartId.clear();
  cachedFiles.clear();
  cachedBytes = 0;
  cacheDirectory = undefined;
  directoryPromise = undefined;
  leftoversChecked = false;
  subscriptions.notifyAll();
}
