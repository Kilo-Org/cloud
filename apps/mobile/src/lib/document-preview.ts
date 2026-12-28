/* eslint-disable max-lines -- document preview ownership keeps remote/local presentation, canonical copies, and stale-copy cleanup under one preview lease */
import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';
import { File } from 'expo-file-system';

import {
  captureFilePartCacheFence,
  copyFilePartCacheFile,
  downloadFilePartCacheFile,
  FILE_PART_CACHE_DIR_NAME,
  type FilePartCacheWriteFence,
  isFilePartCacheFenceCurrent,
  releaseFilePartCacheFile,
  scopedFilePartCacheId,
  writeFilePartCacheData,
} from '@/components/agents/file-part-cache-storage';
import { canonicalPreviewUrl } from '@/components/agents/file-part-preview-cache';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { stripDataUrlBase64Prefix } from '@/lib/base64-data-url';
import {
  downloadRemoteFile,
  getSafeCacheFilename,
  getShareFailureKind,
  type MaterializedRemoteFile,
} from '@/lib/share-remote-file';
import { observeTempFileDeletion, registerTempFile } from '@/lib/temp-file-registry';
import { isAllowedArtifactUrl } from '@/lib/url-authority';

class CacheWriteStaleError extends Error {
  constructor() {
    super('cache-write-stale');
    this.name = 'CacheWriteStaleError';
  }
}

/**
 * Canonical extension per document MIME this app previews natively. Quick Look
 * resolves a file's type from its extension, so a copy whose name has no usable
 * extension is written under the canonical one. Android matches a viewer by the
 * MIME handed to the preview call.
 *
 * Text stays out on purpose: a text part keeps its in-app text preview, and
 * Markdown keeps its rendered preview.
 */
const DOCUMENT_EXTENSION_BY_MIME = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'application/vnd.oasis.opendocument.presentation': 'odp',
  'application/epub+zip': 'epub',
} as const;

type DocumentMime = keyof typeof DOCUMENT_EXTENSION_BY_MIME;

function isDocumentMime(mime: string): mime is DocumentMime {
  // An own-property check, because `in` also matches inherited names such as
  // `constructor`, which are not document MIME types.
  return Object.hasOwn(DOCUMENT_EXTENSION_BY_MIME, mime);
}

/** Part or chip ids whose download or preview is running. A repeated tap joins
 *  nothing and starts nothing. */
const inFlight = new Set<string>();

/** Maximum number of validated document preview copies indexed in memory. */
export const DOCUMENT_PREVIEW_CACHE_MAX_ENTRIES = 64;
/** Inactivity window after which a cached document preview copy is evicted. */
export const DOCUMENT_PREVIEW_CACHE_TTL_MS = 30 * 60 * 1000;

type DocumentPreviewCacheEntry = {
  uri: string;
  lastAccessAt: number;
};

type DocumentPreviewCacheFence = {
  generation: number;
  authEpoch: number;
};

type DocumentPreviewCacheSlot = {
  key: string;
  hit: boolean;
};

/** Map order is recency order (least recently used first). Entries keep only
 *  the on-disk URI and access time, never a data URL payload. */
const documentPreviewCacheEntries = new Map<string, DocumentPreviewCacheEntry>();
let documentPreviewCacheFence: DocumentPreviewCacheFence | undefined = undefined;
/** The most recently handed-off platform viewer URIs. Deleting one while the
 *  viewer may still be reading it would truncate the presentation; retaining
 *  both the current and the superseded presentation protects a backgrounded
 *  viewer. Each mark expires with the cache inactivity window, and the temp
 *  reaper clears it when it drops the file. */
const MAX_PRESENTED_DOCUMENT_PREVIEWS = 2;
const presentedDocumentPreviews = new Map<string, number>();
observeTempFileDeletion(uri => {
  presentedDocumentPreviews.delete(uri);
});

type DocumentPreviewTarget = {
  /** MIME handed to `canPreview` and `preview`; Android matches a viewer by it. */
  mimeType: string;
  /** Canonical extension for the preview copy. */
  extension: string;
};

type DocumentPreviewOutcome =
  | 'opened'
  | 'unavailable'
  | 'file-unavailable'
  | 'failed'
  | 'account-changed'
  | 'busy';

/** The document preview target for a MIME, or null when the file keeps its text
 *  and share choices only. Media and text types return null. */
export function getDocumentPreviewTarget(mime: string | undefined): DocumentPreviewTarget | null {
  const base = mime?.split(';')[0]?.trim().toLowerCase();
  if (base === undefined || base === '' || !isDocumentMime(base)) {
    return null;
  }
  return { mimeType: base, extension: DOCUMENT_EXTENSION_BY_MIME[base] };
}

/**
 * Preview a session attachment through the platform viewer. A `file://` copy is
 * presented as-is; `data:` and `http(s)` copies are materialized into the cache
 * first, kept for the TTL reap, and deleted when the viewer cannot present
 * them.
 */
export function previewRemoteDocument(input: {
  key: string;
  url: string;
  mimeType: string;
  filename?: string;
  untrusted?: boolean;
}): Promise<DocumentPreviewOutcome> {
  const untrusted = input.untrusted === true;
  // A public transcript may reuse viewer part ids, so its preview lease is a
  // separate scope from the viewer's own attachment preview.
  const leaseKey = `${untrusted ? 'public' : 'private'}:${input.key}`;
  return withPreviewLease(leaseKey, () =>
    openRemoteDocument({
      key: input.key,
      url: input.url,
      mimeType: input.mimeType,
      filename: input.filename,
      untrusted,
    })
  );
}

/**
 * Preview a file the composer already owns. The chip keeps its file, so neither
 * a presented nor a failed preview deletes it.
 */
export function previewLocalDocument(input: {
  key: string;
  uri: string;
  mimeType: string;
  filename?: string;
}): Promise<DocumentPreviewOutcome> {
  return withPreviewLease(input.key, () => {
    const target = getDocumentPreviewTarget(input.mimeType);
    if (target === null) {
      return Promise.resolve<DocumentPreviewOutcome>('unavailable');
    }
    const fence = captureFilePartCacheFence(currentAuthEpoch());
    return presentDocumentPreview({
      uri: input.uri,
      target,
      title: input.filename,
      cacheFilename: generation =>
        previewCacheFilename({
          key: input.key,
          filename: input.filename,
          target,
          generation,
          authEpoch: fence.authEpoch,
          untrusted: false,
        }),
      owned: undefined,
      cache: undefined,
      fence,
    });
  });
}

async function openRemoteDocument({
  key,
  url,
  mimeType,
  filename,
  untrusted,
}: {
  key: string;
  url: string;
  mimeType: string;
  filename?: string;
  untrusted: boolean;
}): Promise<DocumentPreviewOutcome> {
  const target = getDocumentPreviewTarget(mimeType);
  if (target === null) {
    return 'unavailable';
  }
  const fence = captureFilePartCacheFence(currentAuthEpoch());
  if (!isFilePartCacheFenceCurrent(fence)) {
    return 'account-changed';
  }
  const materialized = await materializePreviewCopy({
    url,
    key,
    filename,
    target,
    fence,
    untrusted,
  });
  if (materialized === 'file-unavailable') {
    return 'file-unavailable';
  }
  if (materialized === 'failed') {
    return 'failed';
  }
  if (materialized === 'account-changed') {
    return 'account-changed';
  }
  // A download can outlast the account it started under; the copy belongs to
  // the previous owner and must never reach the viewer.
  if (!isFilePartCacheFenceCurrent(fence)) {
    if (materialized.cache !== undefined) {
      evictCachedDocumentPreview(materialized.cache.key);
    }
    materialized.owned?.delete();
    return 'account-changed';
  }
  return presentDocumentPreview({
    uri: materialized.uri,
    target,
    title: filename,
    cacheFilename: generation =>
      previewCacheFilename({
        key,
        filename,
        target,
        generation,
        authEpoch: fence.authEpoch,
        untrusted,
      }),
    owned: materialized.owned,
    cache: materialized.cache,
    fence,
  });
}

async function withPreviewLease(
  key: string,
  run: () => Promise<DocumentPreviewOutcome>
): Promise<DocumentPreviewOutcome> {
  if (inFlight.has(key)) {
    return 'busy';
  }
  inFlight.add(key);
  try {
    return await run();
  } finally {
    inFlight.delete(key);
  }
}

/** Materialize a preview copy and report the copy this call owns, or null when
 *  the copy could not be produced. */
async function materializePreviewCopy({
  url,
  key,
  filename,
  target,
  fence,
  untrusted,
}: {
  url: string;
  key: string;
  filename: string | undefined;
  target: DocumentPreviewTarget;
  fence: FilePartCacheWriteFence;
  untrusted: boolean;
}): Promise<
  | {
      uri: string;
      owned: MaterializedRemoteFile | undefined;
      cache: DocumentPreviewCacheSlot | undefined;
    }
  | 'failed'
  | 'file-unavailable'
  | 'account-changed'
> {
  if (url.startsWith('file://')) {
    return { uri: url, owned: undefined, cache: undefined };
  }
  try {
    if (url.startsWith('data:')) {
      const payload = stripDataUrlBase64Prefix(url, target.mimeType);
      if (payload === undefined) {
        throw new Error('decode-failed');
      }
      const cacheFilename = previewCacheFilename({
        key,
        filename,
        target,
        generation: fence.generation,
        authEpoch: fence.authEpoch,
        untrusted,
      });
      const identity = await dataPayloadFingerprint(payload);
      // Hashing is asynchronous, so an account transition can land while it
      // is pending. Re-check before touching the preview-cache fence so a
      // cleared account cache is never re-seeded with a stale fence.
      if (!isFilePartCacheFenceCurrent(fence)) {
        return 'account-changed';
      }
      const cacheKey = documentPreviewCacheKey({
        kind: 'data',
        fence,
        cacheFilename,
        target,
        identity,
        untrusted,
      });
      const cachedUri = findCachedDocumentPreview(cacheKey, fence);
      if (cachedUri !== undefined) {
        return { uri: cachedUri, owned: undefined, cache: { key: cacheKey, hit: true } };
      }
      const owned = await writeDataUrlToCache(payload, { key, filename, target, untrusted }, fence);
      return { uri: owned.uri, owned, cache: { key: cacheKey, hit: false } };
    }
    let cache: DocumentPreviewCacheSlot | undefined = undefined;
    if (isAllowedArtifactUrl(url)) {
      const canonicalUrl = canonicalPreviewUrl(url);
      if (canonicalUrl !== undefined) {
        const cacheFilename = previewCacheFilename({
          key,
          filename,
          target,
          generation: fence.generation,
          authEpoch: fence.authEpoch,
          untrusted,
        });
        const cacheKey = documentPreviewCacheKey({
          kind: 'http',
          fence,
          cacheFilename,
          target,
          identity: canonicalUrl,
          untrusted,
        });
        const cachedUri = findCachedDocumentPreview(cacheKey, fence);
        if (cachedUri !== undefined) {
          return { uri: cachedUri, owned: undefined, cache: { key: cacheKey, hit: true } };
        }
        cache = { key: cacheKey, hit: false };
      }
    }
    const downloaded = await downloadFilePartCacheFile({
      fence,
      cacheFilename: generation =>
        previewCacheFilename({
          key,
          filename,
          target,
          generation,
          authEpoch: fence.authEpoch,
          untrusted,
        }),
      download: ({ cacheFilename }) =>
        downloadRemoteFile({
          url,
          cacheDirectoryName: FILE_PART_CACHE_DIR_NAME,
          cacheFilename,
          isAllowedUrl: isAllowedArtifactUrl,
        }),
    });
    if (downloaded.status === 'stale') {
      return 'account-changed';
    }
    return { uri: downloaded.file.uri, owned: downloaded.file, cache };
  } catch (error) {
    if (error instanceof CacheWriteStaleError) {
      return 'account-changed';
    }
    return getShareFailureKind(error) === 'file-unavailable' ? 'file-unavailable' : 'failed';
  }
}

async function presentDocumentPreview({
  uri,
  target,
  title,
  cacheFilename,
  owned,
  cache,
  fence,
}: {
  uri: string;
  target: DocumentPreviewTarget;
  title: string | undefined;
  cacheFilename: (generation: number) => string;
  owned: MaterializedRemoteFile | undefined;
  cache: DocumentPreviewCacheSlot | undefined;
  fence: FilePartCacheWriteFence;
}): Promise<DocumentPreviewOutcome> {
  const discardCache = (): void => {
    if (cache !== undefined) {
      evictCachedDocumentPreview(cache.key);
    }
  };
  const source = preparePreviewSource(uri);
  if (source === null) {
    discardCache();
    owned?.delete();
    return 'failed';
  }
  let file = source;
  let ownedCopy = owned;
  if (source.extension.toLowerCase() !== `.${target.extension}`) {
    const renamed = await withCanonicalExtension(source, cacheFilename, fence);
    if (renamed === null) {
      discardCache();
      owned?.delete();
      return 'failed';
    }
    if (renamed.status === 'stale') {
      discardCache();
      owned?.delete();
      return 'account-changed';
    }
    file = renamed.file;
    ownedCopy = renamed.owned;
  }
  let previewable = false;
  try {
    previewable = await file.canPreview({ mimeType: target.mimeType });
  } catch {
    discardCache();
    ownedCopy?.delete();
    return 'failed';
  }
  if (!isFilePartCacheFenceCurrent(fence)) {
    discardCache();
    if (ownedCopy !== owned) {
      owned?.delete();
    }
    ownedCopy?.delete();
    return 'account-changed';
  }
  if (!previewable) {
    discardCache();
    ownedCopy?.delete();
    return 'unavailable';
  }
  try {
    await file.preview({ mimeType: target.mimeType, title });
  } catch {
    // iOS rejects a second presentation, and Android can lose the viewer
    // between the check and the handoff: both leave the user with the retry
    // path instead of an unhandled rejection.
    discardCache();
    ownedCopy?.delete();
    return 'failed';
  }
  // The viewer reads the copy after the handoff returns, so deleting now
  // would truncate that read. A current account hands the copy to the TTL
  // reap; an account transition leaves it in place and skips registration.
  if (!isFilePartCacheFenceCurrent(fence)) {
    return 'account-changed';
  }
  if (ownedCopy !== undefined) {
    registerTempFile(ownedCopy.uri);
    markDocumentPreviewPresented(ownedCopy.uri);
  } else if (cache?.hit === true) {
    registerTempFile(file.uri);
    markDocumentPreviewPresented(file.uri);
  }
  if (cache !== undefined) {
    storeDocumentPreview(cache.key, file.uri, fence);
  }
  return 'opened';
}

/**
 * The file to present, or null when the uri does not name a readable file. A
 * malformed or stale uri must not throw: both callers hand the outcome to a
 * toast, never to an unhandled rejection.
 */
function preparePreviewSource(uri: string): File | null {
  try {
    const file = new File(uri);
    return file.exists ? file : null;
  } catch {
    return null;
  }
}

/**
 * A copy under the canonical extension, because Quick Look resolves a file's
 * type from its name: an attachment named `summary`, or one with an extension
 * the platform does not know, is presented from a copy that carries the MIME's
 * extension. The source file stays untouched for its owner.
 */
async function withCanonicalExtension(
  source: File,
  cacheFilename: (generation: number) => string,
  fence: FilePartCacheWriteFence
): Promise<
  { status: 'written'; file: File; owned: MaterializedRemoteFile } | { status: 'stale' } | null
> {
  try {
    const result = await copyFilePartCacheFile({ source, cacheFilename, fence });
    if (result.status === 'stale') {
      return { status: 'stale' };
    }
    const destination = result.file;
    return {
      status: 'written',
      file: destination,
      owned: {
        uri: destination.uri,
        delete: () => {
          try {
            if (destination.exists) {
              destination.delete();
            }
          } finally {
            releaseFilePartCacheFile(destination.uri);
          }
        },
      },
    };
  } catch {
    return null;
  }
}

function previewCacheFilename({
  key,
  filename,
  target,
  generation = 0,
  authEpoch = 0,
  untrusted = false,
}: {
  key: string;
  filename: string | undefined;
  target: DocumentPreviewTarget;
  generation?: number;
  authEpoch?: number;
  untrusted?: boolean;
}): string {
  const base = filename?.trim() ?? '';
  const stem = base.replace(/\.[^./\\]{1,16}$/, '').trim();
  const scopedId = scopedFilePartCacheId(key, generation);
  // Prefix every document preview copy with its own namespace and transcript
  // scope, so shared-directory deletion never reaches a file-part cache entry
  // or a public transcript's namesake.
  const scope = untrusted ? 'public' : 'private';
  const epochSuffix = authEpoch === 0 ? '' : `-e${authEpoch}`;
  const id = `doc-${scope}-${scopedId}${epochSuffix}`;
  return getSafeCacheFilename({
    id,
    filename: `${stem === '' ? 'attachment' : stem}.${target.extension}`,
  });
}

/** Cryptographic payload identity: distinct same-length base64 bodies must not
 *  share a cache entry. */
function dataPayloadFingerprint(payload: string): Promise<string> {
  return digestStringAsync(CryptoDigestAlgorithm.SHA256, payload);
}

function documentPreviewCacheKey(input: {
  kind: 'data' | 'http';
  fence: FilePartCacheWriteFence;
  cacheFilename: string;
  target: DocumentPreviewTarget;
  identity: string;
  untrusted: boolean;
}): string {
  return JSON.stringify([
    input.kind,
    input.untrusted ? 'public' : 'private',
    input.fence.generation,
    input.fence.authEpoch,
    input.cacheFilename,
    input.target.mimeType,
    input.identity,
  ]);
}

function deleteCachedDocumentPreviewFile(uri: string): void {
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

function isDocumentPreviewUriReferenced(uri: string): boolean {
  for (const entry of documentPreviewCacheEntries.values()) {
    if (entry.uri === uri) {
      return true;
    }
  }
  return false;
}

function markDocumentPreviewPresented(uri: string, now = Date.now()): void {
  // Record the fresh mark before pruning so an expired mark for this same URI
  // cannot delete the file that was just presented.
  presentedDocumentPreviews.delete(uri);
  presentedDocumentPreviews.set(uri, now);
  pruneExpiredDocumentPreviews(now);
  while (presentedDocumentPreviews.size > MAX_PRESENTED_DOCUMENT_PREVIEWS) {
    const oldest = presentedDocumentPreviews.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    presentedDocumentPreviews.delete(oldest);
    deleteCachedDocumentPreviewIfUnreferenced(oldest);
  }
}

function isDocumentPreviewUriProtected(uri: string, now = Date.now()): boolean {
  const presentedAt = presentedDocumentPreviews.get(uri);
  if (presentedAt === undefined) {
    return false;
  }
  if (now - presentedAt < DOCUMENT_PREVIEW_CACHE_TTL_MS) {
    return true;
  }
  presentedDocumentPreviews.delete(uri);
  return false;
}

function deleteCachedDocumentPreviewIfUnreferenced(uri: string): void {
  if (!isDocumentPreviewUriReferenced(uri) && !isDocumentPreviewUriProtected(uri)) {
    deleteCachedDocumentPreviewFile(uri);
  }
}

function clearDocumentPreviewCacheEntries(presentedUris: Iterable<string> = []): void {
  const uris = new Set<string>(presentedUris);
  for (const entry of documentPreviewCacheEntries.values()) {
    uris.add(entry.uri);
  }
  documentPreviewCacheEntries.clear();
  for (const uri of uris) {
    deleteCachedDocumentPreviewIfUnreferenced(uri);
  }
}

/** Delete every cached document preview copy and its in-memory entry at an
 *  account boundary. */
export function clearDocumentPreviewCache(): void {
  const presentedUris = new Set(presentedDocumentPreviews.keys());
  presentedDocumentPreviews.clear();
  clearDocumentPreviewCacheEntries(presentedUris);
  documentPreviewCacheFence = undefined;
}

function syncDocumentPreviewCacheFence(fence: FilePartCacheWriteFence): void {
  if (documentPreviewCacheFence === undefined) {
    documentPreviewCacheFence = { generation: fence.generation, authEpoch: fence.authEpoch };
    return;
  }
  if (
    documentPreviewCacheFence.generation !== fence.generation ||
    documentPreviewCacheFence.authEpoch !== fence.authEpoch
  ) {
    const presentedUris = new Set(presentedDocumentPreviews.keys());
    presentedDocumentPreviews.clear();
    clearDocumentPreviewCacheEntries(presentedUris);
    documentPreviewCacheFence = { generation: fence.generation, authEpoch: fence.authEpoch };
  }
}

function pruneExpiredDocumentPreviews(now = Date.now()): void {
  const expiredPresentedUris: string[] = [];
  for (const [uri, presentedAt] of presentedDocumentPreviews) {
    if (presentedAt <= now - DOCUMENT_PREVIEW_CACHE_TTL_MS) {
      presentedDocumentPreviews.delete(uri);
      expiredPresentedUris.push(uri);
    }
  }
  // Expired presentation marks still belong to the cache: a copy whose entry
  // was already evicted (for example by a failed repeat preview) is deleted
  // here instead of leaking on disk.
  for (const uri of expiredPresentedUris) {
    deleteCachedDocumentPreviewIfUnreferenced(uri);
  }
  for (const [key, entry] of documentPreviewCacheEntries) {
    if (now - entry.lastAccessAt < DOCUMENT_PREVIEW_CACHE_TTL_MS) {
      break;
    }
    documentPreviewCacheEntries.delete(key);
    deleteCachedDocumentPreviewIfUnreferenced(entry.uri);
  }
}

function enforceDocumentPreviewCacheCapacity(): void {
  while (documentPreviewCacheEntries.size > DOCUMENT_PREVIEW_CACHE_MAX_ENTRIES) {
    const oldest = documentPreviewCacheEntries.entries().next().value;
    if (oldest === undefined) {
      break;
    }
    const [key, entry] = oldest;
    documentPreviewCacheEntries.delete(key);
    deleteCachedDocumentPreviewIfUnreferenced(entry.uri);
  }
}

function touchDocumentPreviewEntry(
  key: string,
  entry: DocumentPreviewCacheEntry,
  now = Date.now()
): void {
  entry.lastAccessAt = now;
  documentPreviewCacheEntries.delete(key);
  documentPreviewCacheEntries.set(key, entry);
}

function findCachedDocumentPreview(
  key: string,
  fence: FilePartCacheWriteFence
): string | undefined {
  syncDocumentPreviewCacheFence(fence);
  pruneExpiredDocumentPreviews();
  const entry = documentPreviewCacheEntries.get(key);
  if (entry === undefined) {
    return undefined;
  }
  if (preparePreviewSource(entry.uri) === null) {
    documentPreviewCacheEntries.delete(key);
    deleteCachedDocumentPreviewIfUnreferenced(entry.uri);
    return undefined;
  }
  touchDocumentPreviewEntry(key, entry);
  return entry.uri;
}

function storeDocumentPreview(key: string, uri: string, fence: FilePartCacheWriteFence): void {
  syncDocumentPreviewCacheFence(fence);
  const now = Date.now();
  const existing = documentPreviewCacheEntries.get(key);
  if (existing !== undefined) {
    documentPreviewCacheEntries.delete(key);
    if (existing.uri !== uri) {
      deleteCachedDocumentPreviewIfUnreferenced(existing.uri);
    }
  }
  // Two keys can resolve to the same deterministic on-disk file (for example,
  // two data payloads with the same attachment key and filename). Drop stale
  // keys pointing at the file this write just replaced so they cannot return
  // the new bytes as a cache hit.
  for (const [otherKey, otherEntry] of documentPreviewCacheEntries) {
    if (otherKey !== key && otherEntry.uri === uri) {
      documentPreviewCacheEntries.delete(otherKey);
    }
  }
  documentPreviewCacheEntries.set(key, { uri, lastAccessAt: now });
  // Prune after recording the new entry so an expired entry sharing this URI
  // cannot delete the file the fresh entry now references.
  pruneExpiredDocumentPreviews(now);
  enforceDocumentPreviewCacheCapacity();
}

function evictCachedDocumentPreview(key: string): void {
  const entry = documentPreviewCacheEntries.get(key);
  if (entry === undefined) {
    return;
  }
  documentPreviewCacheEntries.delete(key);
  deleteCachedDocumentPreviewIfUnreferenced(entry.uri);
}

/** Test-only: clear in-memory state between cases without touching disk. */
export function __resetDocumentPreviewCacheForTests(): void {
  documentPreviewCacheEntries.clear();
  documentPreviewCacheFence = undefined;
  presentedDocumentPreviews.clear();
}

async function writeDataUrlToCache(
  payload: string,
  input: {
    key: string;
    filename: string | undefined;
    target: DocumentPreviewTarget;
    untrusted: boolean;
  },
  fence: FilePartCacheWriteFence
): Promise<MaterializedRemoteFile> {
  const result = await writeFilePartCacheData({
    base64: payload,
    fence,
    cacheFilename: generation =>
      previewCacheFilename({
        key: input.key,
        filename: input.filename,
        target: input.target,
        generation,
        authEpoch: fence.authEpoch,
        untrusted: input.untrusted,
      }),
  });
  if (result.status === 'stale') {
    throw new CacheWriteStaleError();
  }
  const file = result.file;
  return {
    uri: file.uri,
    delete: () => {
      try {
        if (file.exists) {
          file.delete();
        }
      } finally {
        releaseFilePartCacheFile(file.uri);
      }
    },
  };
}
