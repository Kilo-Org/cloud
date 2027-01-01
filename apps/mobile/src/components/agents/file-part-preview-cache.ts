import { File } from 'expo-file-system';

import { observeTempFileDeletion } from '@/lib/temp-file-registry';
import { isAllowedArtifactUrl } from '@/lib/url-authority';

import {
  captureFilePartCacheFence,
  type FilePartCacheWriteFence,
  observeFilePartCacheStorageClear,
  releaseFilePartCacheFile,
} from './file-part-cache-storage';
import { type PreviewCopyCacheInput, previewCopyCacheKey } from './preview-copy-identity';

export {
  canonicalPreviewUrl,
  previewCopyFilenameId,
  type PreviewCopyFilenameScope,
} from './preview-copy-identity';
export { previewCopyCacheKey, type PreviewCopyCacheInput };

/** Maximum number of cached remote preview copies kept on disk. */
export const FILE_PART_PREVIEW_CACHE_MAX_ENTRIES = 64;
/** Inactivity window after which a cached remote preview copy is evicted. */
export const FILE_PART_PREVIEW_CACHE_TTL_MS = 30 * 60 * 1000;

const MAX_PRESENTED_PREVIEWS = 2;

export type PreviewCacheNamespace = 'file-part' | 'document';

type PreviewCacheEntry = {
  uri: string;
  lastAccessAt: number;
};

/** Map order is recency order (least recently used first). Both preview cache
 *  kinds share this store so ownership, presented-copy protection, and fence
 *  invalidation stay in one place. */
const entriesByNamespace = {
  'file-part': new Map<string, PreviewCacheEntry>(),
  document: new Map<string, PreviewCacheEntry>(),
} satisfies Record<PreviewCacheNamespace, Map<string, PreviewCacheEntry>>;
let cacheFence: FilePartCacheWriteFence | undefined = undefined;
/** The most recently handed-off platform viewer URIs. Shared across preview
 *  kinds so neither cache deletes a copy another may still present. */
const presentedPreviewUris = new Map<string, number>();

observeTempFileDeletion(uri => {
  presentedPreviewUris.delete(uri);
});

function openExistingFile(uri: string): File | undefined {
  try {
    const file = new File(uri);
    return file.exists ? file : undefined;
  } catch {
    return undefined;
  }
}

function deleteDiskFile(uri: string): void {
  try {
    const file = new File(uri);
    if (file.exists) {
      file.delete();
    }
  } catch {
    // Best-effort cache hygiene; ignore delete failures.
  } finally {
    releaseFilePartCacheFile(uri);
  }
}

function entriesFor(namespace: PreviewCacheNamespace): Map<string, PreviewCacheEntry> {
  return entriesByNamespace[namespace];
}

function isUriReferenced(uri: string): boolean {
  for (const entries of Object.values(entriesByNamespace)) {
    for (const entry of entries.values()) {
      if (entry.uri === uri) {
        return true;
      }
    }
  }
  return false;
}

function isUriProtected(uri: string, now = Date.now()): boolean {
  const presentedAt = presentedPreviewUris.get(uri);
  if (presentedAt === undefined || now - presentedAt < FILE_PART_PREVIEW_CACHE_TTL_MS) {
    return presentedAt !== undefined;
  }
  presentedPreviewUris.delete(uri);
  return false;
}

/** A URI stays on disk while any preview cache entry or active presented mark
 *  still references it. */
function deleteIfUnreferenced(uri: string): void {
  if (!isUriReferenced(uri) && !isUriProtected(uri)) {
    deleteDiskFile(uri);
  }
}

function prunePresentedPreviewUris(now = Date.now()): void {
  for (const [uri, presentedAt] of presentedPreviewUris) {
    if (presentedAt <= now - FILE_PART_PREVIEW_CACHE_TTL_MS) {
      presentedPreviewUris.delete(uri);
      deleteIfUnreferenced(uri);
    }
  }
}

function pruneExpiredEntries(namespace: PreviewCacheNamespace, now = Date.now()): void {
  const entries = entriesFor(namespace);
  for (const [key, entry] of entries) {
    if (now - entry.lastAccessAt < FILE_PART_PREVIEW_CACHE_TTL_MS) {
      break;
    }
    entries.delete(key);
    deleteIfUnreferenced(entry.uri);
  }
}

function enforceCapacity(namespace: PreviewCacheNamespace): void {
  const entries = entriesFor(namespace);
  while (entries.size > FILE_PART_PREVIEW_CACHE_MAX_ENTRIES) {
    const oldest = entries.entries().next().value;
    if (oldest === undefined) {
      break;
    }
    const [key, entry] = oldest;
    entries.delete(key);
    deleteIfUnreferenced(entry.uri);
  }
}

function clearAllPreviewCaches(): void {
  const uris = new Set<string>();
  for (const entries of Object.values(entriesByNamespace)) {
    for (const entry of entries.values()) {
      uris.add(entry.uri);
    }
    entries.clear();
  }
  for (const uri of presentedPreviewUris.keys()) {
    uris.add(uri);
  }
  presentedPreviewUris.clear();
  cacheFence = undefined;
  for (const uri of uris) {
    deleteDiskFile(uri);
  }
}

observeFilePartCacheStorageClear(clearAllPreviewCaches);

function syncFence(fence: FilePartCacheWriteFence): void {
  if (
    cacheFence !== undefined &&
    (cacheFence.generation !== fence.generation || cacheFence.authEpoch !== fence.authEpoch)
  ) {
    clearAllPreviewCaches();
  }
  cacheFence = { generation: fence.generation, authEpoch: fence.authEpoch };
}

export function findSharedPreviewCacheEntry(input: {
  namespace: PreviewCacheNamespace;
  key: string;
  fence?: FilePartCacheWriteFence;
}): { key: string; uri: string; file: File } | undefined {
  if (input.fence !== undefined) {
    syncFence(input.fence);
  }
  prunePresentedPreviewUris();
  pruneExpiredEntries(input.namespace);
  const entries = entriesFor(input.namespace);
  const entry = entries.get(input.key);
  if (entry === undefined) {
    return undefined;
  }
  const file = openExistingFile(entry.uri);
  if (file === undefined) {
    entries.delete(input.key);
    deleteIfUnreferenced(entry.uri);
    return undefined;
  }
  entry.lastAccessAt = Date.now();
  entries.delete(input.key);
  entries.set(input.key, entry);
  return { key: input.key, uri: entry.uri, file };
}

export function storeSharedPreviewCacheEntry(input: {
  namespace: PreviewCacheNamespace;
  key: string;
  uri: string;
  fence?: FilePartCacheWriteFence;
  replaceAliases?: boolean;
}): void {
  if (input.fence !== undefined) {
    syncFence(input.fence);
  }
  const entries = entriesFor(input.namespace);
  const now = Date.now();
  const existing = entries.get(input.key);
  if (existing !== undefined) {
    entries.delete(input.key);
    if (existing.uri !== input.uri) {
      deleteIfUnreferenced(existing.uri);
    }
  }
  if (input.replaceAliases === true) {
    for (const [otherKey, otherEntry] of entries) {
      if (otherKey !== input.key && otherEntry.uri === input.uri) {
        entries.delete(otherKey);
      }
    }
  }
  entries.set(input.key, { uri: input.uri, lastAccessAt: now });
  // Prune after recording the new entry so an expired entry sharing this URI
  // cannot delete the file the fresh entry now references.
  prunePresentedPreviewUris(now);
  pruneExpiredEntries(input.namespace, now);
  enforceCapacity(input.namespace);
}

export function evictSharedPreviewCacheEntry(namespace: PreviewCacheNamespace, key: string): void {
  const entries = entriesFor(namespace);
  const entry = entries.get(key);
  if (entry === undefined) {
    return;
  }
  entries.delete(key);
  deleteIfUnreferenced(entry.uri);
}

export function markPresentedPreviewUri(uri: string, now = Date.now()): void {
  // Record the fresh mark before pruning so an expired mark for this same URI
  // cannot delete the file that was just presented.
  presentedPreviewUris.delete(uri);
  presentedPreviewUris.set(uri, now);
  prunePresentedPreviewUris(now);
  pruneExpiredEntries('document', now);
  while (presentedPreviewUris.size > MAX_PRESENTED_PREVIEWS) {
    const oldest = presentedPreviewUris.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    presentedPreviewUris.delete(oldest);
    deleteIfUnreferenced(oldest);
  }
}

export function clearSharedPreviewCache(options: {
  namespace: PreviewCacheNamespace;
  clearPresentedUris?: boolean;
  resetFence?: boolean;
  deleteFiles?: boolean;
}): void {
  const entries = entriesFor(options.namespace);
  const uris = new Set<string>();
  for (const entry of entries.values()) {
    uris.add(entry.uri);
  }
  entries.clear();
  if (options.clearPresentedUris === true) {
    for (const uri of presentedPreviewUris.keys()) {
      uris.add(uri);
    }
    presentedPreviewUris.clear();
  }
  if (options.resetFence === true) {
    cacheFence = undefined;
  }
  if (options.deleteFiles === false) {
    return;
  }
  for (const uri of uris) {
    deleteIfUnreferenced(uri);
  }
}

/**
 * Look up a cached remote preview copy. Disallowed artifact URLs never read
 * the cache. A missing on-disk copy evicts its stale entry and returns
 * `undefined` so the caller falls back to downloading.
 */
export function findPreviewCopy(
  input: PreviewCopyCacheInput
): { key: string; file: File } | undefined {
  if (!isAllowedArtifactUrl(input.url)) {
    return undefined;
  }
  const key = previewCopyCacheKey(input);
  if (key === undefined) {
    return undefined;
  }
  syncFence(captureFilePartCacheFence(input.epoch));
  const found = findSharedPreviewCacheEntry({ namespace: 'file-part', key });
  if (found === undefined) {
    return undefined;
  }
  return { key: found.key, file: found.file };
}

/** Store a downloaded remote preview copy under the bounded LRU cache. */
export function storePreviewCopy(input: PreviewCopyCacheInput, uri: string): void {
  if (!isAllowedArtifactUrl(input.url)) {
    return;
  }
  const key = previewCopyCacheKey(input);
  if (key === undefined) {
    return;
  }
  syncFence(captureFilePartCacheFence(input.epoch));
  storeSharedPreviewCacheEntry({ namespace: 'file-part', key, uri });
}

/** Evict one cached copy, deleting its disk file when no entry references it. */
export function evictPreviewCopy(key: string): void {
  evictSharedPreviewCacheEntry('file-part', key);
}

/** Delete every cached preview copy and its unreferenced disk file. */
export function clearPreviewCopyCache(): void {
  clearSharedPreviewCache({ namespace: 'file-part' });
}

/** Test-only: clear in-memory state between cases without touching disk. */
export function __resetPreviewCopyCacheForTests(): void {
  clearSharedPreviewCache({
    namespace: 'file-part',
    resetFence: true,
    deleteFiles: false,
  });
}
