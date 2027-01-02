/* eslint-disable max-lines -- cache capture, eviction, renewal indexing, and subscription hooks share this module's private invariants */
import { type File } from 'expo-file-system';
import { useCallback, useSyncExternalStore } from 'react';

import {
  base64DecodedByteLength,
  estimateDataUrlByteLength,
  stripDataUrlBase64Prefix,
} from '@/lib/base64-data-url';
import { getSafeCacheFilename } from '@/lib/share-remote-file';
import { isAllowedArtifactUrl } from '@/lib/url-authority';

import { type CloudAgentAttachmentRef, parseCloudAgentAttachmentUrl } from './file-part-preview';
import { __resetPreviewCopyCacheForTests, clearPreviewCopyCache } from './file-part-preview-cache';
import {
  __resetFilePartCacheStorageForTests,
  captureFilePartCacheFence,
  clearFilePartCacheStorage,
  deleteFilePartCacheFile,
  type FilePartCacheWriteFence,
  isFilePartCacheFenceCurrent,
  scopedFilePartCacheId,
  writeFilePartCacheData,
} from './file-part-cache-storage';
import { createPartSubscriptions } from './part-subscriptions';
import { RenewableDeadlineQueue } from './renewable-deadline-queue';

/** Maximum number of settled (non-pending) file-part entries kept in memory. */
const MAX_FILE_PART_CACHE_ENTRIES = 300;
/** Maximum total bytes of cached file-part attachments kept in memory and on disk. */
const MAX_FILE_PART_CACHE_BYTES = 200 * 1024 * 1024;
/** Maximum number of inline `data:` disk writes allowed in flight at once. */
const MAX_CONCURRENT_DATA_WRITES = 8;
/** Inactivity window after which a cache entry is evicted. */
const FILE_PART_CACHE_TTL_MS = 30 * 60 * 1000;
/** Renewal window before a presigned URL's expiry. The renewal deadline index
 *  stores expiry timestamps, so a retry deadline is shifted by this window to
 *  make the entry eligible exactly when its backoff expires. */
const FILE_PART_RENEW_THRESHOLD_MS = 120_000;

/** A captured FilePart URL. `data:` URLs are written to disk and stored as a
 *  small `file://` URI; `http(s)` URLs are stored as-is. No bytes are
 *  downloaded. */
export type FilePartCacheEntry = {
  // resolved usable URL; ABSENT on ref-only entries
  url?: string;
  mime: string;
  filename?: string;
  attachmentRef?: CloudAgentAttachmentRef;
  // absolute expiry (ms since epoch) of a presigned `url`; old in-memory
  // entries omit `urlExpiresAt` — remove the missing-field branch when no
  // pre-renewal client remains in production
  urlExpiresAt?: number;
  // an automatic URL renew is in flight while the last-good URL is still shown
  renewing?: boolean;
  // last on-demand presign failed; cleared on success/retry
  resolveFailed?: boolean;
  // a `data:` body is being written; `url` lands when the write resolves
  writePending?: boolean;
  // consecutive failed automatic renewals; cleared on a successful renewal
  renewFailureCount?: number;
  // absolute time (ms since epoch) before which automatic renewal stays backed
  // off; cleared on a successful renewal and with the cache entry
  renewRetryAt?: number;
};

/** Private wrapper carrying eviction metadata and the persisted cache file
 *  handle alongside the public entry shape. Map order is recency order (least
 *  recently used first) so expired and over-capacity entries evict from the
 *  front. */
type CachedFilePart = {
  entry: FilePartCacheEntry;
  lastAccessAt: number;
  diskFile?: File;
  bytes: number;
};

/** Reactive map of partId → captured FilePart entry. First write wins. */
const entriesByPartId = new Map<string, CachedFilePart>();
/** Number of settled (non-pending) records, kept incrementally for O(1) cap
 *  checks. */
let settledEntryCount = 0;
/** Sum of the cached records' byte weights, kept incrementally for O(1) cap
 *  checks. */
let cachedBytes = 0;
const renewableDeadlines = new RenewableDeadlineQueue();
const subscriptions = createPartSubscriptions();
type PendingWrite = { token: number; reservedBytes: number };
type QueuedDataWrite = { partId: string; token: number; start: () => void };
/** Pending `data:` writes keyed by partId. Each write carries a monotonic token
 *  so a stale, evicted, or superseded write never publishes or clears a newer
 *  write's pending state. `reservedBytes` accounts for overwrite bytes that are
 *  not yet reflected in `entriesByPartId`. */
const pendingWritesByPartId = new Map<string, PendingWrite>();
/** Inline `data:` writes waiting for an in-flight slot, in FIFO order. */
const pendingDataWriteQueue = new Map<string, QueuedDataWrite>();
/** Number of inline `data:` disk writes currently in flight. */
let inFlightDataWrites = 0;
let nextWriteToken = 0;
/** Bumped by every reset; a write that started before a reset never publishes
 *  its entry into the next account's map. */
let cacheGeneration = 0;

function emitChange(partId: string): void {
  subscriptions.notify(partId);
}

function isSettled(record: CachedFilePart): boolean {
  return record.entry.writePending !== true;
}

function isPending(partId: string, record: CachedFilePart): boolean {
  return !isSettled(record) || pendingWritesByPartId.has(partId);
}

/** Cached bytes not held by a live subscriber, optionally excluding one part.
 *  Pending overwrite reservations count beside settled records so anchored
 *  entries can temporarily push the cache above the byte cap without blocking
 *  other entries. */
function nonPinnedCachedBytesExcept(partIdToExclude?: string): number {
  let nonPinned = 0;
  for (const [partId, record] of entriesByPartId) {
    if (partId !== partIdToExclude && !subscriptions.hasSubscribers(partId)) {
      nonPinned += record.bytes;
    }
  }
  for (const [partId, pending] of pendingWritesByPartId) {
    if (partId !== partIdToExclude && !subscriptions.hasSubscribers(partId)) {
      nonPinned += pending.reservedBytes;
    }
  }
  return nonPinned;
}

function nonPinnedCachedBytes(): number {
  return nonPinnedCachedBytesExcept();
}

/** Make room for `additionalBytes` of new cache data by evicting settled,
 *  unsubscribed records and, when allowed, cancelling reservations for writes
 *  that have not published a record. Returns false without evicting when the
 *  budget cannot fit. Pending records are never evicted. */
function ensureByteBudget(
  partId: string,
  additionalBytes: number,
  options?: { cancelUnpublishedWrites?: boolean }
): boolean {
  // A mounted part's own bytes are pinned and do not need room from other
  // entries, matching how enforceCapacity skips subscribed records.
  if (subscriptions.hasSubscribers(partId)) {
    return true;
  }
  const baseBytes = nonPinnedCachedBytesExcept(partId);
  if (baseBytes + additionalBytes <= MAX_FILE_PART_CACHE_BYTES) {
    return true;
  }
  const evictionCandidates: { partId: string; record: CachedFilePart }[] = [];
  let freedByEvictions = 0;
  for (const [candidateId, record] of entriesByPartId) {
    if (
      candidateId !== partId &&
      !subscriptions.hasSubscribers(candidateId) &&
      !isPending(candidateId, record) &&
      record.bytes > 0
    ) {
      evictionCandidates.push({ partId: candidateId, record });
      freedByEvictions += record.bytes;
    }
  }
  const unpublishedWriteIds: string[] = [];
  let freedByUnpublishedWrites = 0;
  if (options?.cancelUnpublishedWrites === true) {
    for (const [candidateId, pending] of pendingWritesByPartId) {
      if (
        candidateId !== partId &&
        !subscriptions.hasSubscribers(candidateId) &&
        !entriesByPartId.has(candidateId) &&
        pending.reservedBytes > 0 &&
        isQueuedPendingWrite(candidateId, pending.token)
      ) {
        unpublishedWriteIds.push(candidateId);
        freedByUnpublishedWrites += pending.reservedBytes;
      }
    }
  }
  if (
    baseBytes - freedByEvictions - freedByUnpublishedWrites + additionalBytes >
    MAX_FILE_PART_CACHE_BYTES
  ) {
    return false;
  }
  let remainingBytes = baseBytes + additionalBytes;
  const evictedPartIds: string[] = [];
  for (const candidate of evictionCandidates) {
    if (remainingBytes <= MAX_FILE_PART_CACHE_BYTES) {
      break;
    }
    evictRecord(candidate.partId, candidate.record);
    remainingBytes -= candidate.record.bytes;
    evictedPartIds.push(candidate.partId);
  }
  if (remainingBytes > MAX_FILE_PART_CACHE_BYTES) {
    for (const candidateId of unpublishedWriteIds) {
      if (remainingBytes <= MAX_FILE_PART_CACHE_BYTES) {
        break;
      }
      const reservedBytes = pendingWritesByPartId.get(candidateId)?.reservedBytes ?? 0;
      cancelPendingDataWrite(candidateId);
      remainingBytes -= reservedBytes;
    }
  }
  notifyEvictions(evictedPartIds.length > 0 ? evictedPartIds : undefined);
  return remainingBytes <= MAX_FILE_PART_CACHE_BYTES;
}

/** True while the pending write is waiting for a concurrency slot rather than
 *  already running native disk work. Only queued writes can be cancelled under
 *  byte pressure without wasting an in-flight write. */
function isQueuedPendingWrite(partId: string, token: number): boolean {
  return pendingDataWriteQueue.get(partId)?.token === token;
}

/** Cancel a pending `data:` write for `partId`, dropping any queued job and its
 *  byte reservation. An in-flight write observes the missing token when it
 *  resolves and cleans up without publishing. */
function cancelPendingDataWrite(partId: string): void {
  const pending = pendingWritesByPartId.get(partId);
  if (pending === undefined) {
    return;
  }
  const queued = pendingDataWriteQueue.get(partId);
  if (queued?.token === pending.token) {
    pendingDataWriteQueue.delete(partId);
  }
  cachedBytes -= pending.reservedBytes;
  pendingWritesByPartId.delete(partId);
}

function beginPendingWrite(partId: string, reservedBytes: number): number {
  cancelPendingDataWrite(partId);
  const token = nextWriteToken + 1;
  nextWriteToken = token;
  pendingWritesByPartId.set(partId, { token, reservedBytes });
  cachedBytes += reservedBytes;
  return token;
}

function finishPendingWrite(partId: string, token: number): boolean {
  const pending = pendingWritesByPartId.get(partId);
  if (pending?.token !== token) {
    return false;
  }
  pendingWritesByPartId.delete(partId);
  cachedBytes -= pending.reservedBytes;
  return true;
}

function isRenewableEntry(entry: FilePartCacheEntry): boolean {
  return entry.attachmentRef !== undefined && entry.url !== undefined;
}

export function getFilePartRenewDueInMs(deadlineMs: number, now: number): number {
  if (!Number.isFinite(deadlineMs)) {
    return 0;
  }
  return Math.max(0, deadlineMs - now - FILE_PART_RENEW_THRESHOLD_MS);
}

export function isFilePartRenewDue(entry: FilePartCacheEntry, now: number): boolean {
  return isRenewableEntry(entry) && renewableDeadline(entry) <= now + FILE_PART_RENEW_THRESHOLD_MS;
}

function deleteDiskFile(file: File | undefined): void {
  deleteFilePartCacheFile(file);
}

/** True when a current-generation entry still points at `file`. A pre-reset
 *  write owns only its own generation-tagged path, but its cleanup must never
 *  delete a path that a newer generation has already published. */
function isDiskFileReferenced(file: File | undefined): boolean {
  if (file === undefined) {
    return false;
  }
  for (const record of entriesByPartId.values()) {
    if (record.diskFile?.uri === file.uri) {
      return true;
    }
  }
  return false;
}

function evictRecord(partId: string, record: CachedFilePart): void {
  cancelPendingDataWrite(partId);
  entriesByPartId.delete(partId);
  if (isSettled(record)) {
    settledEntryCount -= 1;
  }
  cachedBytes -= record.bytes;
  renewableDeadlines.delete(partId);
  deleteDiskFile(record.diskFile);
}

/** Notify evicted part ids only after the caller finished iterating the map, so
 *  a subscriber's synchronous store read cannot re-enter the eviction loop. */
function notifyEvictions(evictedPartIds: readonly string[] | undefined): void {
  if (evictedPartIds === undefined) {
    return;
  }
  for (const partId of evictedPartIds) {
    emitChange(partId);
  }
}

/** Evict entries past the inactivity window from the front of the recency map. */
function pruneExpired(now = Date.now()): void {
  const hotPartIds: string[] = [];
  let evictedPartIds: string[] | undefined = undefined;
  for (const [partId, record] of entriesByPartId) {
    if (now - record.lastAccessAt < FILE_PART_CACHE_TTL_MS) {
      break;
    }
    // Pending writes are protected from eviction; subscribed entries are still
    // on screen, so refresh their recency instead of evicting them.
    if (subscriptions.hasSubscribers(partId)) {
      hotPartIds.push(partId);
    } else if (!isPending(partId, record)) {
      evictRecord(partId, record);
      (evictedPartIds ??= []).push(partId);
    }
  }
  for (const partId of hotPartIds) {
    const record = entriesByPartId.get(partId);
    if (record !== undefined) {
      touchRecord(partId, record, now);
    }
  }
  notifyEvictions(evictedPartIds);
}

/** Evict least-recently-used settled entries until the entry and byte caps are
 *  respected. Pending records are never evicted. */
function enforceCapacity(now = Date.now(), protectedPartId?: string): void {
  const hotPartIds: string[] = [];
  let evictedPartIds: string[] | undefined = undefined;
  let nonPinnedBytes = nonPinnedCachedBytes();
  for (const [partId, record] of entriesByPartId) {
    const overEntries = settledEntryCount > MAX_FILE_PART_CACHE_ENTRIES;
    const overBytes = nonPinnedBytes > MAX_FILE_PART_CACHE_BYTES;
    if (!overEntries && !overBytes) {
      break;
    }
    if (subscriptions.hasSubscribers(partId)) {
      hotPartIds.push(partId);
    } else if (
      partId !== protectedPartId &&
      !isPending(partId, record) &&
      (overEntries || record.bytes > 0)
    ) {
      evictRecord(partId, record);
      nonPinnedBytes -= record.bytes;
      (evictedPartIds ??= []).push(partId);
    }
  }
  if (nonPinnedBytes > MAX_FILE_PART_CACHE_BYTES) {
    for (const [partId, pending] of pendingWritesByPartId) {
      if (nonPinnedBytes <= MAX_FILE_PART_CACHE_BYTES) {
        break;
      }
      if (
        partId !== protectedPartId &&
        !subscriptions.hasSubscribers(partId) &&
        !entriesByPartId.has(partId) &&
        pending.reservedBytes > 0 &&
        isQueuedPendingWrite(partId, pending.token)
      ) {
        const reservedBytes = pending.reservedBytes;
        cancelPendingDataWrite(partId);
        nonPinnedBytes -= reservedBytes;
      }
    }
  }
  for (const partId of hotPartIds) {
    const record = entriesByPartId.get(partId);
    if (record !== undefined) {
      touchRecord(partId, record, now);
    }
  }
  notifyEvictions(evictedPartIds);
}

function touchRecord(partId: string, record: CachedFilePart, now = Date.now()): void {
  record.lastAccessAt = now;
  entriesByPartId.delete(partId);
  entriesByPartId.set(partId, record);
}

type StoreRecordMeta = { diskFile?: File; bytes?: number };

function storeRecord(partId: string, entry: FilePartCacheEntry, meta?: StoreRecordMeta): void {
  const diskFile = meta?.diskFile;
  const bytes = meta?.bytes ?? 0;
  const now = Date.now();
  const existing = entriesByPartId.get(partId);
  if (existing !== undefined) {
    if (existing.diskFile !== undefined && existing.diskFile.uri !== diskFile?.uri) {
      deleteDiskFile(existing.diskFile);
    }
    if (isSettled(existing)) {
      settledEntryCount -= 1;
    }
    cachedBytes -= existing.bytes;
  }
  entriesByPartId.delete(partId);
  const record: CachedFilePart = {
    entry,
    lastAccessAt: now,
    ...(diskFile !== undefined ? { diskFile } : {}),
    bytes,
  };
  entriesByPartId.set(partId, record);
  cachedBytes += bytes;
  if (isSettled(record)) {
    settledEntryCount += 1;
  }
  pruneExpired(now);
  enforceCapacity(now, partId);
}

function updateRecordEntry(
  partId: string,
  record: CachedFilePart,
  entry: FilePartCacheEntry
): void {
  record.entry = entry;
  touchRecord(partId, record);
}

type PersistedDataUrl = { url: string; diskFile?: File; bytes: number };

type StrippedDataUrlContent =
  | { kind: 'base64'; base64: string; bytes: number }
  | { kind: 'raw'; bytes: number };

function stripDataUrlContent(
  part: Readonly<{ url: string; mime: string }>
): StrippedDataUrlContent {
  const stripped = stripDataUrlBase64Prefix(part.url, part.mime);
  if (stripped === undefined) {
    return { kind: 'raw', bytes: part.url.length };
  }
  return {
    kind: 'base64',
    base64: stripped,
    bytes: base64DecodedByteLength(stripped),
  };
}

/**
 * Write a `data:` URL's base64 body to the cache and resolve its `file://` URI.
 * `File.write` is the asynchronous API: the base64 decode and the disk write run
 * on the native side, so the JS thread keeps rendering the transcript while a
 * multi-megabyte attachment is persisted. Resolves the raw URL when the data
 * is not base64 or the write fails. Never throws.
 */
type PersistedDataUrlOutcome = PersistedDataUrl & { stale?: boolean };

type PersistDataUrlContext = {
  partId: string;
  part: Readonly<{ url: string; mime: string; filename?: string }>;
  stripped: StrippedDataUrlContent;
};

async function persistDataUrl(
  { partId, part, stripped }: PersistDataUrlContext,
  fence: FilePartCacheWriteFence,
  token: number
): Promise<PersistedDataUrlOutcome> {
  if (stripped.kind === 'raw') {
    return { url: part.url, bytes: stripped.bytes };
  }
  try {
    const result = await writeFilePartCacheData({
      base64: stripped.base64,
      fence,
      cacheFilename: generation =>
        getSafeCacheFilename({
          // Every write owns a write-id-scoped filename so it can never overwrite
          // a published record's file or another part's in-flight destination.
          id: scopedFilePartCacheId(`${partId}-w${token}`, generation),
          filename: part.filename ?? 'file',
        }),
    });
    if (result.status === 'stale') {
      return { url: part.url, bytes: part.url.length, stale: true };
    }
    return {
      url: result.file.uri,
      diskFile: result.file,
      bytes: stripped.bytes,
    };
  } catch {
    return { url: part.url, bytes: part.url.length };
  }
}

function entryFor(
  part: Readonly<{ url: string; mime: string; filename?: string }>,
  url: string
): FilePartCacheEntry {
  return {
    url,
    mime: part.mime,
    ...(part.filename ? { filename: part.filename } : {}),
  };
}

function drainDataWriteQueue(): void {
  let availableSlots = MAX_CONCURRENT_DATA_WRITES - inFlightDataWrites;
  while (availableSlots > 0) {
    const next = pendingDataWriteQueue.values().next().value;
    if (next === undefined) {
      return;
    }
    pendingDataWriteQueue.delete(next.partId);
    if (pendingWritesByPartId.get(next.partId)?.token === next.token) {
      next.start();
      availableSlots -= 1;
    }
  }
}

/** Persist a `data:` body off the caller's turn and hand the resulting URL to
 *  `publish` once the write resolves, unless a reset intervened. A stale write
 *  that still belongs to the current cache generation settles a pending entry
 *  with the raw data URL so an aborted auth transition cannot pin it. */
function persistAndPublish(
  context: PersistDataUrlContext,
  handlers: {
    publish: (resolved: PersistedDataUrl) => void;
    settlePending?: () => void;
  },
  reservedBytes = 0
): void {
  const { partId } = context;
  const token = beginPendingWrite(partId, reservedBytes);
  const generation = cacheGeneration;
  const fence = captureFilePartCacheFence();
  const start = () => {
    inFlightDataWrites += 1;
    void (async () => {
      try {
        const resolved = await persistDataUrl(context, fence, token);
        const isCurrentWrite = () =>
          generation === cacheGeneration && pendingWritesByPartId.get(partId)?.token === token;
        if (isCurrentWrite() && resolved.stale !== true && isFilePartCacheFenceCurrent(fence)) {
          finishPendingWrite(partId, token);
          handlers.publish(resolved);
        } else {
          if (!isDiskFileReferenced(resolved.diskFile)) {
            deleteDiskFile(resolved.diskFile);
          }
          if (isCurrentWrite()) {
            finishPendingWrite(partId, token);
            handlers.settlePending?.();
          }
        }
      } finally {
        inFlightDataWrites = Math.max(0, inFlightDataWrites - 1);
        if (generation === cacheGeneration && pendingWritesByPartId.get(partId)?.token === token) {
          finishPendingWrite(partId, token);
        }
        drainDataWriteQueue();
      }
    })();
  };
  if (inFlightDataWrites < MAX_CONCURRENT_DATA_WRITES) {
    start();
  } else {
    pendingDataWriteQueue.set(partId, { partId, token, start });
  }
}

function dropOversizedResult(partId: string, diskFile: File | undefined): void {
  const record = entriesByPartId.get(partId);
  if (record !== undefined && !isSettled(record)) {
    evictRecord(partId, record);
    emitChange(partId);
  }
  const deletedByEvict = record?.diskFile !== undefined && record.diskFile.uri === diskFile?.uri;
  if (!deletedByEvict && !isDiskFileReferenced(diskFile)) {
    deleteDiskFile(diskFile);
  }
}

/**
 * Record a captured FilePart URL. A `data:` URL is written to disk and stored
 * as a `file://` URI; an `http(s)` URL is stored as-is. Never downloads bytes.
 * A cloud-agent sandbox `file://` attachment URL stores a ref-only entry (no
 * `url` key) for later on-demand presigning. First write wins: a later call
 * for the same `partId` is a no-op. A `data:` part publishes a `writePending`
 * entry immediately and its `url` when the write resolves, so the renderer
 * shows a loading surface instead of the inline base64 body.
 */
export function cacheFilePart(
  partId: string,
  part: Readonly<{ url: string; mime: string; filename?: string }>
): void {
  pruneExpired();
  if (entriesByPartId.has(partId) || pendingWritesByPartId.has(partId)) {
    return;
  }
  const ref = parseCloudAgentAttachmentUrl(part.url);
  if (ref) {
    storeRecord(partId, {
      mime: part.mime,
      ...(part.filename ? { filename: part.filename } : {}),
      attachmentRef: ref,
    });
    emitChange(partId);
    return;
  }
  if (!isUsableFilePartUrl(part.url)) {
    return;
  }
  if (!part.url.startsWith('data:')) {
    storeRecord(partId, entryFor(part, part.url));
    emitChange(partId);
    return;
  }
  if (estimateDataUrlByteLength(part.url, part.mime) > MAX_FILE_PART_CACHE_BYTES) {
    return;
  }
  const stripped = stripDataUrlContent(part);
  if (!ensureByteBudget(partId, stripped.bytes)) {
    return;
  }
  storeRecord(
    partId,
    {
      mime: part.mime,
      ...(part.filename ? { filename: part.filename } : {}),
      writePending: true,
    },
    { bytes: stripped.bytes }
  );
  emitChange(partId);
  persistAndPublish(
    { partId, part, stripped },
    {
      publish: ({ url, diskFile, bytes }) => {
        if (bytes > MAX_FILE_PART_CACHE_BYTES) {
          dropOversizedResult(partId, diskFile);
          return;
        }
        storeRecord(partId, entryFor(part, url), { diskFile, bytes });
        emitChange(partId);
      },
      settlePending: () => {
        if (entriesByPartId.get(partId)?.entry.writePending !== true) {
          return;
        }
        if (part.url.length > MAX_FILE_PART_CACHE_BYTES) {
          dropOversizedResult(partId, undefined);
          return;
        }
        storeRecord(partId, entryFor(part, part.url), { bytes: part.url.length });
        emitChange(partId);
      },
    }
  );
}

/**
 * Replace a cached entry with a freshly resolved URL (e.g. a re-presigned
 * download URL). Preserves any attachment reference and clears the failed
 * mark. If the URL is unusable the entry is not written. A `data:` value
 * is written off the caller's turn like {@link cacheFilePart}.
 */
export function overwriteFilePartCacheEntry(
  partId: string,
  part: Readonly<{
    url: string;
    mime: string;
    filename?: string;
    urlExpiresAt?: number;
    attachmentRef?: CloudAgentAttachmentRef;
  }>
): void {
  pruneExpired();
  if (!isUsableFilePartUrl(part.url)) {
    return;
  }
  if (!part.url.startsWith('data:')) {
    cancelPendingDataWrite(partId);
    applyOverwrite(partId, part);
    return;
  }
  if (estimateDataUrlByteLength(part.url, part.mime) > MAX_FILE_PART_CACHE_BYTES) {
    return;
  }
  const stripped = stripDataUrlContent(part);
  if (!ensureByteBudget(partId, stripped.bytes, { cancelUnpublishedWrites: true })) {
    return;
  }
  persistAndPublish(
    { partId, part, stripped },
    {
      publish: ({ url, diskFile, bytes }) => {
        if (bytes > MAX_FILE_PART_CACHE_BYTES) {
          dropOversizedResult(partId, diskFile);
          return;
        }
        applyOverwrite(partId, part, { url, diskFile, bytes });
      },
      settlePending: () => {
        const record = entriesByPartId.get(partId);
        if (record === undefined || isSettled(record)) {
          return;
        }
        if (part.url.length > MAX_FILE_PART_CACHE_BYTES) {
          dropOversizedResult(partId, undefined);
          return;
        }
        applyOverwrite(partId, part, { url: part.url, bytes: part.url.length });
      },
    },
    stripped.bytes
  );
}

function renewableDeadline(entry: FilePartCacheEntry): number {
  const expiresAt = entry.urlExpiresAt;
  const expiryDeadline =
    expiresAt !== undefined && Number.isFinite(expiresAt) ? expiresAt : Number.NEGATIVE_INFINITY;
  const retryAt = entry.renewRetryAt;
  if (retryAt === undefined || !Number.isFinite(retryAt)) {
    return expiryDeadline;
  }
  return Math.max(expiryDeadline, retryAt + FILE_PART_RENEW_THRESHOLD_MS);
}

function syncRenewableDeadline(partId: string, entry: FilePartCacheEntry): void {
  if (isRenewableEntry(entry) && subscriptions.hasSubscribers(partId)) {
    renewableDeadlines.set(partId, renewableDeadline(entry));
  } else {
    renewableDeadlines.delete(partId);
  }
}

function applyOverwrite(
  partId: string,
  part: Readonly<{
    url: string;
    mime: string;
    filename?: string;
    urlExpiresAt?: number;
    attachmentRef?: CloudAgentAttachmentRef;
  }>,
  resolved?: Readonly<{ url: string; diskFile?: File; bytes: number }>
): void {
  const attachmentRef = part.attachmentRef ?? entriesByPartId.get(partId)?.entry.attachmentRef;
  const entry: FilePartCacheEntry = {
    url: resolved?.url ?? part.url,
    mime: part.mime,
    ...(part.filename ? { filename: part.filename } : {}),
    ...(part.urlExpiresAt !== undefined ? { urlExpiresAt: part.urlExpiresAt } : {}),
    attachmentRef,
  };
  storeRecord(partId, entry, { diskFile: resolved?.diskFile, bytes: resolved?.bytes ?? 0 });
  syncRenewableDeadline(partId, entry);
  emitChange(partId);
}

/** Mark an entry's last on-demand presign as failed. When no entry exists yet
 *  (an initial presign that resolved before any cache write), a ref-only failed
 *  entry is materialized so the mounted hook leaves `resolving` and retry works. */
export function markFilePartResolveFailed(
  partId: string,
  fallback?: Readonly<{
    attachmentRef: CloudAgentAttachmentRef;
    mime: string;
    filename?: string;
  }>
): void {
  pruneExpired();
  const record = entriesByPartId.get(partId);
  if (!record) {
    if (fallback === undefined) {
      return;
    }
    storeRecord(partId, {
      mime: fallback.mime,
      ...(fallback.filename ? { filename: fallback.filename } : {}),
      attachmentRef: fallback.attachmentRef,
      resolveFailed: true,
    });
    emitChange(partId);
    return;
  }
  const next = { ...record.entry, resolveFailed: true };
  delete next.renewing;
  updateRecordEntry(partId, record, next);
  emitChange(partId);
}

/** Clear the failed mark from an existing entry. */
export function clearFilePartResolveFailed(partId: string): void {
  pruneExpired();
  const record = entriesByPartId.get(partId);
  if (!record) {
    return;
  }
  const next = { ...record.entry };
  delete next.resolveFailed;
  updateRecordEntry(partId, record, next);
  emitChange(partId);
}

/** Mark an existing entry as having an automatic URL renew in flight. */
export function markFilePartRenewing(partId: string): void {
  pruneExpired();
  const record = entriesByPartId.get(partId);
  if (!record) {
    return;
  }
  updateRecordEntry(partId, record, { ...record.entry, renewing: true });
  emitChange(partId);
}

/** Clear the renewing mark from an existing entry. */
export function clearFilePartRenewing(partId: string): void {
  pruneExpired();
  const record = entriesByPartId.get(partId);
  if (!record) {
    return;
  }
  const next = { ...record.entry };
  delete next.renewing;
  updateRecordEntry(partId, record, next);
  emitChange(partId);
}

/**
 * Record a failed renewal for an existing entry: clear the in-flight mark,
 * preserve the last-good URL and actual expiry, and move the indexed renewal
 * deadline out to the retry backoff. The retry metadata lives on the bounded,
 * TTL-evicted cache entry so eviction and cache resets drop it with the entry.
 */
export function markFilePartRenewFailed(
  partId: string,
  failureCount: number,
  retryAt: number
): void {
  pruneExpired();
  const record = entriesByPartId.get(partId);
  if (!record) {
    return;
  }
  const next: FilePartCacheEntry = {
    ...record.entry,
    renewFailureCount: failureCount,
    renewRetryAt: retryAt,
  };
  delete next.renewing;
  updateRecordEntry(partId, record, next);
  syncRenewableDeadline(partId, next);
  emitChange(partId);
}

/** True while this part has at least one mounted cache subscriber. */
export function hasActiveFilePartSubscribers(partId: string): boolean {
  return subscriptions.hasSubscribers(partId);
}

/** True while any part has at least one mounted cache subscriber. */
export function hasAnyActiveFilePartSubscribers(): boolean {
  return subscriptions.hasAnySubscribers();
}

/** Synchronous lookup used by tests. */
export function getFilePartCacheEntry(partId: string): FilePartCacheEntry | undefined {
  pruneExpired();
  const record = entriesByPartId.get(partId);
  if (!record) {
    return undefined;
  }
  touchRecord(partId, record);
  return record.entry;
}

export function getFilePartCacheGeneration(): number {
  return cacheGeneration;
}

/** Copy of the in-memory map for the resolver's renewal sweep. */
export function listFilePartCacheEntries(): readonly {
  partId: string;
  entry: FilePartCacheEntry;
}[] {
  pruneExpired();
  return Array.from(entriesByPartId, ([partId, record]) => ({ partId, entry: record.entry }));
}

/** Earliest renewal deadline across cached entries carrying both an attachment
 *  ref and a URL, or `undefined` when nothing is renewable. Missing or
 *  non-finite expiries are indexed as `-Infinity`. */
export function getEarliestRenewableExpiresAt(): number | undefined {
  pruneExpired();
  return renewableDeadlines.peekDeadline();
}

/** Renewable entries whose expiry is at or before `cutoffMs`, in heap order.
 *  Missing or non-finite expiries are always included. */
export function listDueFilePartCacheEntries(cutoffMs: number): readonly {
  partId: string;
  entry: FilePartCacheEntry;
}[] {
  pruneExpired();
  const due: { partId: string; entry: FilePartCacheEntry }[] = [];
  for (const partId of renewableDeadlines.listAtOrBefore(cutoffMs)) {
    const record = entriesByPartId.get(partId);
    if (record !== undefined) {
      due.push({ partId, entry: record.entry });
    }
  }
  return due;
}

/** Renewable entries due for a renew at `now`, honoring any failure backoff. */
export function listDueFilePartRenewals(now: number): readonly {
  partId: string;
  entry: FilePartCacheEntry;
}[] {
  return listDueFilePartCacheEntries(now + FILE_PART_RENEW_THRESHOLD_MS).filter(({ entry }) =>
    isFilePartRenewDue(entry, now)
  );
}

/**
 * Reactive lookup of a captured FilePart entry. Returns `undefined` until a
 * write is recorded for `partId`. The snapshot is the entry object itself so
 * a post-mount write (e.g. an on-demand presign) re-renders that part's
 * subscribers; a write for another part does not wake them.
 */
export function useFilePartCache(partId: string, enabled = true): FilePartCacheEntry | undefined {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!enabled) {
        return () => undefined;
      }
      // Evict entries that were already stale before subscribing, so mounting
      // does not resurrect an expired record; entries with a live subscriber
      // stay hot while the listener remains registered.
      pruneExpired();
      const unsubscribe = subscriptions.subscribe(partId, listener);
      const record = entriesByPartId.get(partId);
      if (record) {
        touchRecord(partId, record);
        syncRenewableDeadline(partId, record.entry);
      }
      let subscribed = true;
      return () => {
        if (!subscribed) {
          return;
        }
        subscribed = false;
        unsubscribe();
        if (subscriptions.hasSubscribers(partId)) {
          return;
        }
        renewableDeadlines.delete(partId);
        pruneExpired();
        enforceCapacity();
      };
    },
    [partId, enabled]
  );
  const getSnapshot = useCallback(() => {
    if (!enabled) {
      return undefined;
    }
    return entriesByPartId.get(partId)?.entry;
  }, [partId, enabled]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * True only for `data:` URLs and URLs allowed by the artifact origin check: R2
 * `https` storage in release builds, plus the configured development origin in
 * development. Other `http(s)` URLs (arbitrary hosts, cleartext HTTP,
 * loopback/LAN/link-local addresses, userinfo, or non-default ports) are never
 * cached or rendered.
 */
export function isUsableFilePartUrl(url: string): boolean {
  return url.startsWith('data:') || isAllowedArtifactUrl(url);
}

/**
 * Delete the on-disk cache directory (if present) and reset the in-memory
 * map for sign-out or account switch. Best-effort: a delete failure never
 * throws. The modern file-system API only deletes synchronously, so this runs
 * on the teardown's own turn; a `data:` write still in flight when it runs
 * sees the bumped generation and publishes nothing.
 */
export function clearFilePartCache(): void {
  clearPreviewCopyCache();
  clearFilePartCacheStorage();
  cacheGeneration += 1;
  pendingWritesByPartId.clear();
  pendingDataWriteQueue.clear();
  entriesByPartId.clear();
  settledEntryCount = 0;
  cachedBytes = 0;
  renewableDeadlines.clear();
  subscriptions.notifyAll();
}

/** Test-only: clear in-memory state between cases. */
export function __resetFilePartCacheForTests(): void {
  __resetPreviewCopyCacheForTests();
  __resetFilePartCacheStorageForTests();
  cacheGeneration += 1;
  pendingWritesByPartId.clear();
  pendingDataWriteQueue.clear();
  entriesByPartId.clear();
  settledEntryCount = 0;
  cachedBytes = 0;
  renewableDeadlines.clear();
  nextWriteToken = 0;
  subscriptions.notifyAll();
}
