/* eslint-disable max-lines -- document preview ownership keeps remote/local presentation, canonical copies, and stale-copy cleanup under one preview lease */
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
import { stripDataUrlBase64Prefix } from '@/components/agents/tool-card-image-cache';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  downloadRemoteFile,
  getSafeCacheFilename,
  getShareFailureKind,
  type MaterializedRemoteFile,
} from '@/lib/share-remote-file';
import { registerTempFile } from '@/lib/temp-file-registry';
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
}): Promise<DocumentPreviewOutcome> {
  return withPreviewLease(input.key, () => openRemoteDocument(input));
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
        }),
      owned: undefined,
      fence,
    });
  });
}

async function openRemoteDocument({
  key,
  url,
  mimeType,
  filename,
}: {
  key: string;
  url: string;
  mimeType: string;
  filename?: string;
}): Promise<DocumentPreviewOutcome> {
  const target = getDocumentPreviewTarget(mimeType);
  if (target === null) {
    return 'unavailable';
  }
  const fence = captureFilePartCacheFence(currentAuthEpoch());
  if (!isFilePartCacheFenceCurrent(fence)) {
    return 'account-changed';
  }
  const materialized = await materializePreviewCopy({ url, key, filename, target, fence });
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
    materialized.owned?.delete();
    return 'account-changed';
  }
  return presentDocumentPreview({
    uri: materialized.uri,
    target,
    title: filename,
    cacheFilename: generation =>
      previewCacheFilename({ key, filename, target, generation, authEpoch: fence.authEpoch }),
    owned: materialized.owned,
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
}: {
  url: string;
  key: string;
  filename: string | undefined;
  target: DocumentPreviewTarget;
  fence: FilePartCacheWriteFence;
}): Promise<
  | { uri: string; owned: MaterializedRemoteFile | undefined }
  | 'failed'
  | 'file-unavailable'
  | 'account-changed'
> {
  if (url.startsWith('file://')) {
    return { uri: url, owned: undefined };
  }
  try {
    if (url.startsWith('data:')) {
      const owned = await writeDataUrlToCache(url, { key, filename, target }, fence);
      return { uri: owned.uri, owned };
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
    return { uri: downloaded.file.uri, owned: downloaded.file };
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
  fence,
}: {
  uri: string;
  target: DocumentPreviewTarget;
  title: string | undefined;
  cacheFilename: (generation: number) => string;
  owned: MaterializedRemoteFile | undefined;
  fence: FilePartCacheWriteFence;
}): Promise<DocumentPreviewOutcome> {
  const source = preparePreviewSource(uri);
  if (source === null) {
    owned?.delete();
    return 'failed';
  }
  let file = source;
  let ownedCopy = owned;
  if (source.extension.toLowerCase() !== `.${target.extension}`) {
    const renamed = await withCanonicalExtension(source, cacheFilename, fence);
    if (renamed === null) {
      owned?.delete();
      return 'failed';
    }
    if (renamed.status === 'stale') {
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
    ownedCopy?.delete();
    return 'failed';
  }
  if (!isFilePartCacheFenceCurrent(fence)) {
    if (ownedCopy !== owned) {
      owned?.delete();
    }
    ownedCopy?.delete();
    return 'account-changed';
  }
  if (!previewable) {
    ownedCopy?.delete();
    return 'unavailable';
  }
  try {
    await file.preview({ mimeType: target.mimeType, title });
  } catch {
    // iOS rejects a second presentation, and Android can lose the viewer
    // between the check and the handoff: both leave the user with the retry
    // path instead of an unhandled rejection.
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
}: {
  key: string;
  filename: string | undefined;
  target: DocumentPreviewTarget;
  generation?: number;
  authEpoch?: number;
}): string {
  const base = filename?.trim() ?? '';
  const stem = base.replace(/\.[^./\\]{1,16}$/, '').trim();
  const scopedId = scopedFilePartCacheId(key, generation);
  const id = authEpoch === 0 ? scopedId : `${scopedId}-e${authEpoch}`;
  return getSafeCacheFilename({
    id,
    filename: `${stem === '' ? 'attachment' : stem}.${target.extension}`,
  });
}

async function writeDataUrlToCache(
  url: string,
  input: { key: string; filename: string | undefined; target: DocumentPreviewTarget },
  fence: FilePartCacheWriteFence
): Promise<MaterializedRemoteFile> {
  const payload = stripDataUrlBase64Prefix(url, input.target.mimeType);
  if (payload === undefined) {
    throw new Error('decode-failed');
  }
  const result = await writeFilePartCacheData({
    base64: payload,
    fence,
    cacheFilename: generation =>
      previewCacheFilename({
        ...input,
        generation,
        authEpoch: fence.authEpoch,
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
