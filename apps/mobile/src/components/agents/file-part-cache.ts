/* eslint-disable max-lines -- cache capture, eviction, renewal indexing, and subscription hooks share this module's private invariants */
import { Directory, File, Paths } from 'expo-file-system';
import { useCallback, useSyncExternalStore } from 'react';

import { getSafeCacheFilename } from '@/lib/share-remote-file';
import { isAllowedArtifactUrl } from '@/lib/url-authority';

import { type CloudAgentAttachmentRef, parseCloudAgentAttachmentUrl } from './file-part-preview';
import { createPartSubscriptions } from './part-subscriptions';
import { RenewableDeadlineQueue } from './renewable-deadline-queue';
import { stripDataUrlBase64Prefix } from './tool-card-image-cache';

const CACHE_DIR_NAME = 'session-file-parts';
/** Maximum number of settled (non-pending) file-part entries kept in memory. */
const MAX_FILE_PART_CACHE_ENTRIES = 300;
/** Maximum total bytes held by settled cached attachments: persisted `data:`
 *  file bodies plus inline `data:` URL fallbacks. */
const MAX_FILE_PART_CACHE_BYTES = 50 * 1024 * 1024;
/** Inactivity window after which a cache entry is evicted. */
const FILE_PART_CACHE_TTL_MS = 30 * 60 * 1000;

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
};

/** Private wrapper carrying eviction metadata and the persisted cache file
 *  handle alongside the public entry shape. Map order is recency order (least
 *  recently used first) so expired and over-capacity entries evict from the
 *  front. */
type CachedFilePart = {
  entry: FilePartCacheEntry;
  lastAccessAt: number;
  bytes: number;
  diskFile?: File;
};

/** Reactive map of partId → captured FilePart entry. First write wins. */
const entriesByPartId = new Map<string, CachedFilePart>();
/** Number of settled (non-pending) records, kept incrementally for O(1) cap
 *  checks. */
let settledEntryCount = 0;
/** Total bytes held by settled records, kept incrementally for O(1) budget
 *  checks. */
let settledBytes = 0;
const renewableDeadlines = new RenewableDeadlineQueue();
const subscriptions = createPartSubscriptions();
/** Part ids whose `data:` body is still being written; keeps first write wins
 *  while the bytes land instead of publishing an entry with no file behind it. */
const pendingPartIds = new Set<string>();
/** Part ids with at least one mounted `useFilePartCache` subscriber. Such
 *  entries stay hot: eviction refreshes their recency instead of dropping an
 *  attachment a component is still rendering. */
const activeSubscriberCounts = new Map<string, number>();
/** Bumped by every reset; a write that started before a reset never publishes
 *  its entry into the next account's map. */
let cacheGeneration = 0;
/** Bumped by every cache clear; tags generation-specific cache files so a
 *  pre-reset write cannot overwrite or delete the next generation's file. The
 *  first generation keeps the legacy file id so existing cached files stay
 *  usable. */
let cacheDiskGeneration = 0;
/** Number of `data:` writes in flight, so a test reset with an unresolved write
 *  cannot reuse a generation that write still owns. */
let inFlightDiskWrites = 0;
/** Whether this process has swept files an earlier one left behind. */
let leftoversChecked = false;

function emitChange(partId: string): void {
  subscriptions.notify(partId);
}

function isSettled(record: CachedFilePart): boolean {
  return record.entry.writePending !== true;
}

function isPending(partId: string, record: CachedFilePart): boolean {
  return !isSettled(record) || pendingPartIds.has(partId);
}

function hasActiveSubscribers(partId: string): boolean {
  return (activeSubscriberCounts.get(partId) ?? 0) > 0;
}

/** Decoded byte count of a base64 payload, from its length and padding. */
function base64DecodedByteLength(payload: string): number {
  let padding = 0;
  if (payload.endsWith('==')) {
    padding = 2;
  } else if (payload.endsWith('=')) {
    padding = 1;
  }
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

/** Files from an earlier process are reused by name but not counted by this
 *  one, so a directory already past the byte budget starts over. Minimal
 *  Directory implementations without `list` are left alone. */
function sweepOversizedLeftovers(directory: Directory): void {
  if (leftoversChecked) {
    return;
  }
  const list = (directory as { list?: () => unknown[] }).list;
  if (list === undefined) {
    return;
  }
  leftoversChecked = true;
  try {
    let bytes = 0;
    for (const entry of list.call(directory)) {
      if (entry instanceof File) {
        bytes += entry.size;
      }
    }
    if (bytes > MAX_FILE_PART_CACHE_BYTES) {
      directory.delete();
      directory.create({ idempotent: true, intermediates: true });
    }
  } catch {
    // Best-effort cache hygiene; the caller's write reports a real failure.
  }
}

function deleteDiskFile(file: File | undefined): void {
  if (!file) {
    return;
  }
  try {
    file.delete();
  } catch {
    // Best-effort cache hygiene; ignore delete failures.
  }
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
  entriesByPartId.delete(partId);
  if (isSettled(record)) {
    settledEntryCount -= 1;
    settledBytes -= record.bytes;
  }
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
    if (hasActiveSubscribers(partId)) {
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

/** Evict least-recently-used settled entries until both the entry cap and the
 *  byte budget are respected. When only the byte budget is exceeded, zero-byte
 *  entries are skipped because evicting them would not free any bytes. */
function enforceCapacity(now = Date.now()): void {
  const hotPartIds: string[] = [];
  let evictedPartIds: string[] | undefined = undefined;
  for (const [partId, record] of entriesByPartId) {
    const entriesOver = settledEntryCount > MAX_FILE_PART_CACHE_ENTRIES;
    const bytesOver = settledBytes > MAX_FILE_PART_CACHE_BYTES;
    if (!entriesOver && !bytesOver) {
      break;
    }
    if (hasActiveSubscribers(partId)) {
      hotPartIds.push(partId);
    } else if (!isPending(partId, record) && (entriesOver || record.bytes > 0)) {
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

function touchRecord(partId: string, record: CachedFilePart, now = Date.now()): void {
  record.lastAccessAt = now;
  entriesByPartId.delete(partId);
  entriesByPartId.set(partId, record);
}

function storeRecord(
  partId: string,
  entry: FilePartCacheEntry,
  persisted?: Readonly<{ diskFile?: File; bytes?: number }>
): void {
  const now = Date.now();
  const diskFile = persisted?.diskFile;
  const bytes = persisted?.bytes ?? 0;
  const existing = entriesByPartId.get(partId);
  if (existing !== undefined) {
    if (existing.diskFile !== undefined && existing.diskFile.uri !== diskFile?.uri) {
      deleteDiskFile(existing.diskFile);
    }
    if (isSettled(existing)) {
      settledEntryCount -= 1;
      settledBytes -= existing.bytes;
    }
  }
  entriesByPartId.delete(partId);
  const record: CachedFilePart = {
    entry,
    lastAccessAt: now,
    bytes,
    ...(diskFile !== undefined ? { diskFile } : {}),
  };
  entriesByPartId.set(partId, record);
  if (isSettled(record)) {
    settledEntryCount += 1;
    settledBytes += bytes;
  }
  pruneExpired(now);
  enforceCapacity(now);
}

function updateRecordEntry(
  partId: string,
  record: CachedFilePart,
  entry: FilePartCacheEntry
): void {
  record.entry = entry;
  touchRecord(partId, record);
}

/**
 * Write a `data:` URL's base64 body to the cache and resolve its `file://` URI.
 * `File.write` is the asynchronous API: the base64 decode and the disk write run
 * on the native side, so the JS thread keeps rendering the transcript while a
 * multi-megabyte attachment is persisted. Resolves the raw URL when the payload
 * is not base64 or the write fails. Never throws.
 */
async function persistDataUrl(
  partId: string,
  payload: Readonly<{ url: string; mime: string; filename?: string }>,
  diskGeneration: number
): Promise<{ url: string; diskFile?: File; bytes: number }> {
  const stripped = stripDataUrlBase64Prefix(payload.url, payload.mime);
  if (stripped === undefined) {
    return { url: payload.url, bytes: payload.url.length };
  }
  let file: File | undefined = undefined;
  try {
    const directory = new Directory(Paths.cache, CACHE_DIR_NAME);
    directory.create({ idempotent: true, intermediates: true });
    sweepOversizedLeftovers(directory);
    file = new File(
      directory,
      getSafeCacheFilename({
        id: diskGeneration === 0 ? partId : `${partId}-g${diskGeneration}`,
        filename: payload.filename ?? 'file',
      })
    );
    await file.write(stripped, { encoding: 'base64' });
    return { url: file.uri, diskFile: file, bytes: base64DecodedByteLength(stripped) };
  } catch {
    if (!isDiskFileReferenced(file)) {
      deleteDiskFile(file);
    }
    return { url: payload.url, bytes: payload.url.length };
  }
}

function entryFor(
  payload: Readonly<{ url: string; mime: string; filename?: string }>,
  url: string
): FilePartCacheEntry {
  return {
    url,
    mime: payload.mime,
    ...(payload.filename ? { filename: payload.filename } : {}),
  };
}

/** Persist a `data:` payload off the caller's turn and hand the resulting URL to
 *  `publish` once the write resolves, unless a reset intervened. */
function persistAndPublish(
  partId: string,
  payload: Readonly<{ url: string; mime: string; filename?: string }>,
  publish: (url: string, diskFile: File | undefined, bytes: number) => void
): void {
  pendingPartIds.add(partId);
  const generation = cacheGeneration;
  const diskGeneration = cacheDiskGeneration;
  inFlightDiskWrites += 1;
  void (async () => {
    try {
      const { url, diskFile, bytes } = await persistDataUrl(partId, payload, diskGeneration);
      if (generation === cacheGeneration) {
        publish(url, diskFile, bytes);
      } else if (!isDiskFileReferenced(diskFile)) {
        deleteDiskFile(diskFile);
      }
    } finally {
      inFlightDiskWrites -= 1;
      if (generation === cacheGeneration) {
        pendingPartIds.delete(partId);
      }
    }
  })();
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
  payload: Readonly<{ url: string; mime: string; filename?: string }>
): void {
  pruneExpired();
  if (entriesByPartId.has(partId) || pendingPartIds.has(partId)) {
    return;
  }
  const ref = parseCloudAgentAttachmentUrl(payload.url);
  if (ref) {
    storeRecord(partId, {
      mime: payload.mime,
      ...(payload.filename ? { filename: payload.filename } : {}),
      attachmentRef: ref,
    });
    emitChange(partId);
    return;
  }
  if (!isUsableFilePartUrl(payload.url)) {
    return;
  }
  if (!payload.url.startsWith('data:')) {
    storeRecord(partId, entryFor(payload, payload.url));
    emitChange(partId);
    return;
  }
  storeRecord(partId, {
    mime: payload.mime,
    ...(payload.filename ? { filename: payload.filename } : {}),
    writePending: true,
  });
  emitChange(partId);
  persistAndPublish(partId, payload, (url, diskFile, bytes) => {
    storeRecord(partId, entryFor(payload, url), { diskFile, bytes });
    emitChange(partId);
  });
}

/**
 * Replace a cached entry with a freshly resolved URL (e.g. a re-presigned
 * download URL). Preserves any attachment reference and clears the failed
 * mark. If the payload URL is unusable the entry is not written. A `data:`
 * payload is written off the caller's turn like {@link cacheFilePart}.
 */
export function overwriteFilePartCacheEntry(
  partId: string,
  payload: Readonly<{ url: string; mime: string; filename?: string; urlExpiresAt?: number }>
): void {
  pruneExpired();
  if (!isUsableFilePartUrl(payload.url)) {
    return;
  }
  if (!payload.url.startsWith('data:')) {
    applyOverwrite(partId, payload);
    return;
  }
  persistAndPublish(partId, payload, (url, diskFile, bytes) => {
    applyOverwrite(partId, payload, {
      url,
      bytes,
      ...(diskFile !== undefined ? { diskFile } : {}),
    });
  });
}

function renewableDeadline(entry: FilePartCacheEntry): number {
  const expiresAt = entry.urlExpiresAt;
  return expiresAt !== undefined && Number.isFinite(expiresAt)
    ? expiresAt
    : Number.NEGATIVE_INFINITY;
}

function applyOverwrite(
  partId: string,
  payload: Readonly<{ url: string; mime: string; filename?: string; urlExpiresAt?: number }>,
  resolved?: Readonly<{ url: string; diskFile?: File; bytes: number }>
): void {
  const attachmentRef = entriesByPartId.get(partId)?.entry.attachmentRef;
  const entry: FilePartCacheEntry = {
    url: resolved?.url ?? payload.url,
    mime: payload.mime,
    ...(payload.filename ? { filename: payload.filename } : {}),
    ...(payload.urlExpiresAt !== undefined ? { urlExpiresAt: payload.urlExpiresAt } : {}),
    attachmentRef,
  };
  storeRecord(partId, entry, resolved);
  if (attachmentRef !== undefined) {
    renewableDeadlines.set(partId, renewableDeadline(entry));
  } else {
    renewableDeadlines.delete(partId);
  }
  emitChange(partId);
}

/** Mark an existing entry's last on-demand presign as failed. */
export function markFilePartResolveFailed(partId: string): void {
  pruneExpired();
  const record = entriesByPartId.get(partId);
  if (!record) {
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
      // stay hot once the count is recorded below.
      pruneExpired();
      activeSubscriberCounts.set(partId, (activeSubscriberCounts.get(partId) ?? 0) + 1);
      const record = entriesByPartId.get(partId);
      if (record) {
        touchRecord(partId, record);
      }
      const unsubscribe = subscriptions.subscribe(partId, listener);
      let subscribed = true;
      return () => {
        if (!subscribed) {
          return;
        }
        subscribed = false;
        unsubscribe();
        const remaining = (activeSubscriberCounts.get(partId) ?? 1) - 1;
        if (remaining > 0) {
          activeSubscriberCounts.set(partId, remaining);
          return;
        }
        activeSubscriberCounts.delete(partId);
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
  try {
    const directory = new Directory(Paths.cache, CACHE_DIR_NAME);
    if (directory.exists) {
      directory.delete();
    }
  } catch {
    // Best-effort cache hygiene; ignore delete failures.
  }
  cacheGeneration += 1;
  cacheDiskGeneration += 1;
  pendingPartIds.clear();
  entriesByPartId.clear();
  settledEntryCount = 0;
  settledBytes = 0;
  leftoversChecked = false;
  renewableDeadlines.clear();
  subscriptions.notifyAll();
}

/** Test-only: clear in-memory state between cases. */
export function __resetFilePartCacheForTests(): void {
  cacheGeneration += 1;
  cacheDiskGeneration = inFlightDiskWrites > 0 ? cacheDiskGeneration + 1 : 0;
  activeSubscriberCounts.clear();
  pendingPartIds.clear();
  entriesByPartId.clear();
  settledEntryCount = 0;
  settledBytes = 0;
  leftoversChecked = false;
  renewableDeadlines.clear();
  subscriptions.notifyAll();
}
