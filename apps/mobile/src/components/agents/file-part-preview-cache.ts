import { File } from 'expo-file-system';

import { isAllowedArtifactUrl, parseHttpUrlAuthority } from '@/lib/url-authority';

import { releaseFilePartCacheFile } from './file-part-cache-storage';

/** Maximum number of cached remote preview copies kept on disk. */
export const FILE_PART_PREVIEW_CACHE_MAX_ENTRIES = 64;
/** Inactivity window after which a cached remote preview copy is evicted. */
export const FILE_PART_PREVIEW_CACHE_TTL_MS = 30 * 60 * 1000;

export type PreviewCopyCacheInput = {
  partId: string;
  url: string;
  epoch: number;
  untrusted: boolean;
};

type PreviewCopyCacheEntry = {
  uri: string;
  lastAccessAt: number;
};

/** Map order is recency order (least recently used first). */
const entriesByKey = new Map<string, PreviewCopyCacheEntry>();
let activeEpoch: number | undefined = undefined;

/**
 * Canonical identity of a remote preview URL: origin + pathname, dropping the
 * presigned query and fragment so a renewed signature reuses the same copy.
 */
export function canonicalPreviewUrl(url: string): string | undefined {
  const authority = parseHttpUrlAuthority(url);
  if (authority === null || authority.hasUserInfo) {
    return undefined;
  }
  const schemeEnd = url.indexOf('://');
  const remainder = url.slice(schemeEnd + 3);
  const authorityEnd = remainder.search(/[/?#\\]/);
  let path = authorityEnd === -1 ? '' : remainder.slice(authorityEnd);
  const pathEnd = path.search(/[?#]/);
  if (pathEnd !== -1) {
    path = path.slice(0, pathEnd);
  }
  if (path === '') {
    path = '/';
  }
  const port =
    authority.port === '' ||
    (authority.protocol === 'https' && authority.port === '443') ||
    (authority.protocol === 'http' && authority.port === '80')
      ? ''
      : `:${authority.port}`;
  return `${authority.protocol}://${authority.hostname}${port}${path}`;
}

export function previewCopyCacheKey(input: PreviewCopyCacheInput): string | undefined {
  const canonical = canonicalPreviewUrl(input.url);
  if (canonical === undefined) {
    return undefined;
  }
  return JSON.stringify([
    input.epoch,
    input.untrusted ? 'public' : 'private',
    input.partId,
    canonical,
  ]);
}

/* oxlint-disable unicorn/number-literal-case -- oxfmt writes lowercase hex */
/** Stable filename-safe hash of a canonical preview URL. */
function previewUrlHash(canonicalUrl: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  const modulus = 2 ** 32;
  for (const character of canonicalUrl) {
    const code = character.codePointAt(0) ?? 0;
    first = (first * 65599 + code) % modulus;
    second = (second * 65537 + code) % modulus;
  }
  const high = first.toString(16).padStart(8, '0');
  const low = second.toString(16).padStart(8, '0');
  return `${high}${low}`;
}
/* oxlint-enable unicorn/number-literal-case */

export type PreviewCopyFilenameScope = {
  untrusted: boolean;
  canonicalUrl?: string;
};

/**
 * Cache filename id with an isolated prefix for public transcripts and, for
 * remote URLs, a hash of the canonical URL so distinct URLs for the same part
 * never overwrite each other's cached copy. The third argument accepts either
 * the boolean public-transcript flag or a scope carrying the canonical URL.
 */
export function previewCopyFilenameId(
  partId: string,
  epoch: number,
  scope: boolean | PreviewCopyFilenameScope
): string {
  if (scope === true || scope === false) {
    return `${scope ? 'public-' : ''}${partId}-${epoch}`;
  }
  const base = `${scope.untrusted ? 'public-' : ''}${partId}-${epoch}`;
  return scope.canonicalUrl === undefined ? base : `${base}-${previewUrlHash(scope.canonicalUrl)}`;
}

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

function isUriReferenced(uri: string): boolean {
  for (const entry of entriesByKey.values()) {
    if (entry.uri === uri) {
      return true;
    }
  }
  return false;
}

function deleteIfUnreferenced(uri: string): void {
  if (!isUriReferenced(uri)) {
    deleteDiskFile(uri);
  }
}

function clearEntries(): void {
  const uris = new Set<string>();
  for (const entry of entriesByKey.values()) {
    uris.add(entry.uri);
  }
  entriesByKey.clear();
  for (const uri of uris) {
    deleteDiskFile(uri);
  }
}

function syncEpoch(epoch: number): void {
  if (activeEpoch === undefined) {
    activeEpoch = epoch;
    return;
  }
  if (activeEpoch !== epoch) {
    clearEntries();
    activeEpoch = epoch;
  }
}

function pruneExpired(now = Date.now()): void {
  for (const [key, entry] of entriesByKey) {
    if (now - entry.lastAccessAt < FILE_PART_PREVIEW_CACHE_TTL_MS) {
      break;
    }
    entriesByKey.delete(key);
    deleteIfUnreferenced(entry.uri);
  }
}

function enforceCapacity(): void {
  while (entriesByKey.size > FILE_PART_PREVIEW_CACHE_MAX_ENTRIES) {
    const oldest = entriesByKey.entries().next().value;
    if (oldest === undefined) {
      break;
    }
    const [key, entry] = oldest;
    entriesByKey.delete(key);
    deleteIfUnreferenced(entry.uri);
  }
}

function touch(key: string, entry: PreviewCopyCacheEntry, now = Date.now()): void {
  entry.lastAccessAt = now;
  entriesByKey.delete(key);
  entriesByKey.set(key, entry);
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
  syncEpoch(input.epoch);
  pruneExpired();
  const entry = entriesByKey.get(key);
  if (entry === undefined) {
    return undefined;
  }
  const file = openExistingFile(entry.uri);
  if (file === undefined) {
    entriesByKey.delete(key);
    deleteIfUnreferenced(entry.uri);
    return undefined;
  }
  touch(key, entry);
  return { key, file };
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
  syncEpoch(input.epoch);
  const now = Date.now();
  const existing = entriesByKey.get(key);
  if (existing !== undefined) {
    entriesByKey.delete(key);
    if (existing.uri !== uri) {
      deleteIfUnreferenced(existing.uri);
    }
  }
  entriesByKey.set(key, { uri, lastAccessAt: now });
  // Prune after recording the new entry so an expired entry sharing this URI
  // cannot delete the file the fresh entry now references.
  pruneExpired(now);
  enforceCapacity();
}

/** Evict one cached copy, deleting its disk file when no entry references it. */
export function evictPreviewCopy(key: string): void {
  const entry = entriesByKey.get(key);
  if (entry === undefined) {
    return;
  }
  entriesByKey.delete(key);
  deleteIfUnreferenced(entry.uri);
}

/** Delete every cached preview copy and its unreferenced disk file. */
export function clearPreviewCopyCache(): void {
  clearEntries();
  activeEpoch = undefined;
}

/** Test-only: clear in-memory state between cases without touching disk. */
export function __resetPreviewCopyCacheForTests(): void {
  entriesByKey.clear();
  activeEpoch = undefined;
}
