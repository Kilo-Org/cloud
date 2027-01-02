/* eslint-disable max-lines -- one cohesive transfer module: redirect resolution, the byte cap, deadlines, and safe cache naming share the same failure contract */
import { withDeadline } from '@kilocode/event-service';
import { Directory, File, Paths } from 'expo-file-system';
import { fetch } from 'expo/fetch';
import * as Sharing from 'expo-sharing';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

import { registerTempFile, replaceTempFile } from './temp-file-registry';
import { isAbortError, isRequestDeadlineError } from './telemetry/abort-classification';
import { isPublicHttpsUrl, resolveAllowedRedirectTarget } from './url-authority';
import { truncateFilenameUtf8, truncateUtf8, utf8ByteLength } from './utf8-utils';

const MAX_CACHE_FILENAME_BYTES = 255;
const MAX_CACHE_ID_BYTES = 96;

/** Default cap for one materialized remote file: 25 MiB. */
export const SHARE_DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024;

/** Redirect hops a download follows before it is blocked. */
const SHARE_MAX_REDIRECTS = 5;

/**
 * How long a share's transfer may take. A phone on a bad connection still
 * finishes a session attachment or an invoice inside this; past it the caller
 * gets `download-timeout` instead of an indefinite spinner.
 */
const SHARE_DOWNLOAD_DEADLINE_MS = 30_000;

export type ShareRemoteFileReason =
  | 'sharing-unavailable'
  | 'download-timeout'
  | 'download-network'
  | 'download-http-status'
  | 'download-failed'
  | 'download-too-large'
  | 'download-url-blocked';

export class ShareRemoteFileError extends Error {
  readonly reason: ShareRemoteFileReason;
  /** The response status for `download-http-status`; `undefined` otherwise. */
  readonly httpStatus: number | undefined;

  constructor(reason: ShareRemoteFileReason, options?: { cause?: unknown; httpStatus?: number }) {
    super(reason, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ShareRemoteFileError';
    this.reason = reason;
    this.httpStatus = options?.httpStatus;
  }
}

/**
 * A 4xx that names a definitive refusal: the request as written can never
 * succeed, so the surface says the file is unavailable. 408 and 429 are
 * explicitly retryable; 401 and 403 are retried too, because a cloud-agent
 * attachment URL is a presigned link that a later tap re-signs. A 5xx is the
 * origin's own bad moment, not a fact about the file.
 */
function isTerminalStatus(status: number): boolean {
  if (status === 401 || status === 403 || status === 408 || status === 429) {
    return false;
  }
  return status >= 400 && status < 500;
}

/** What the user can do about a failed share, which is what the copy asks. */
export type ShareFailureKind = 'sharing-unavailable' | 'retry' | 'file-unavailable' | 'general';

export function getShareFailureKind(error: unknown): ShareFailureKind {
  if (!(error instanceof ShareRemoteFileError)) {
    return 'general';
  }
  if (error.reason === 'sharing-unavailable') {
    return 'sharing-unavailable';
  }
  if (error.reason === 'download-too-large' || error.reason === 'download-url-blocked') {
    return 'file-unavailable';
  }
  if (error.reason === 'download-http-status') {
    return error.httpStatus !== undefined && isTerminalStatus(error.httpStatus)
      ? 'file-unavailable'
      : 'retry';
  }
  return 'retry';
}

export type MaterializedRemoteFile = {
  uri: string;
  delete: () => void;
};

/** `'cancelled'` when an account transition stopped the share; otherwise undefined. */
export type ShareCancelled = 'cancelled';

function isShareFenceCurrent(epoch: number): boolean {
  return isCurrentAuthEpoch(epoch) && !isSignOutActive();
}

/**
 * A copy of `sink` that reports a rejected write as `download-failed`. `pipeTo`
 * rejects with either end's error, so the sink is the only side that can say
 * the file itself could not be written — and it says so with the module's own
 * type, which classification then passes through untouched.
 */
function markLocalWrites(sink: WritableStream<Uint8Array>): WritableStream<Uint8Array> {
  const writer = sink.getWriter();
  return new WritableStream<Uint8Array>({
    async write(chunk) {
      try {
        await writer.write(chunk);
      } catch (error) {
        throw new ShareRemoteFileError('download-failed', { cause: error });
      }
    },
    close: () => writer.close(),
    abort: reason => writer.abort(reason),
  });
}

/** Read one response header, tolerating minimal test doubles without `headers`. */
function responseHeader(response: Response, name: string): string | null {
  const headers = (response as { headers?: { get?: (name: string) => string | null } }).headers;
  return headers?.get?.(name) ?? null;
}

/** Parse a non-negative integer Content-Length, or null when absent/malformed. */
function declaredContentLength(response: Response): number | null {
  const header = responseHeader(response, 'content-length');
  if (header === null || !/^\d+$/.test(header.trim())) {
    return null;
  }
  const declared = Number(header);
  return Number.isSafeInteger(declared) ? declared : null;
}

/**
 * Wrap `sink` so cumulative streamed bytes above `maxBytes` reject before the
 * offending chunk is written to disk.
 */
function capWrites(sink: WritableStream<Uint8Array>, maxBytes: number): WritableStream<Uint8Array> {
  const writer = sink.getWriter();
  let total = 0;
  return new WritableStream<Uint8Array>({
    async write(chunk) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        const error = new ShareRemoteFileError('download-too-large');
        // A write rejection errors this stream without calling its abort
        // callback, leaving the inner writer (and the native file handle)
        // locked. Release it explicitly before refusing the transfer.
        try {
          await writer.abort(error);
        } catch {
          // The transfer already failed; the cap verdict still stands.
        }
        throw error;
      }
      await writer.write(chunk);
    },
    close: () => writer.close(),
    abort: reason => writer.abort(reason),
  });
}

/**
 * Fetch `url`, following a redirect only while each hop stays allowed. A disallowed target or excessive redirect chain cancels
 * the response body and rejects as `download-url-blocked`.
 */
async function fetchAllowedResponse({
  url,
  init,
  isAllowedUrl,
  hop = 0,
}: {
  url: string;
  init: RequestInit;
  isAllowedUrl: (url: string) => boolean;
  hop?: number;
}): Promise<Response> {
  const response = await fetch(url, { ...init, redirect: 'manual' });
  const isRedirect =
    response.status === 301 ||
    response.status === 302 ||
    response.status === 303 ||
    response.status === 307 ||
    response.status === 308;
  if (!isRedirect) {
    return response;
  }
  const next =
    hop < SHARE_MAX_REDIRECTS
      ? resolveAllowedRedirectTarget(url, responseHeader(response, 'location'), isAllowedUrl)
      : null;
  if (next === null || !isAllowedUrl(next)) {
    try {
      await response.body?.cancel();
    } catch {
      // The redirect carries no bytes worth keeping; the block is the verdict.
    }
    throw new ShareRemoteFileError('download-url-blocked');
  }
  try {
    await response.body?.cancel();
  } catch {
    // The body is released only for cleanup; following the allowed hop still wins.
  }
  return fetchAllowedResponse({ url: next, init, isAllowedUrl, hop: hop + 1 });
}

/**
 * Fetch `url` into `target`, streaming the body into the file instead of
 * buffering it. A non-2xx response writes nothing and releases the body.
 */
async function fetchIntoFile({
  url,
  target,
  signal,
  maxBytes,
  isAllowedUrl,
}: {
  url: string;
  target: File;
  signal: AbortSignal;
  maxBytes: number | null;
  isAllowedUrl: (url: string) => boolean;
}): Promise<void> {
  const response = await fetchAllowedResponse({ url, init: { signal }, isAllowedUrl });
  if (!response.ok) {
    // The caller keeps no bytes from a failed status, so release the body
    // rather than leaving the connection's stream unread.
    try {
      await response.body?.cancel();
    } catch {
      // The failed response carries no bytes worth keeping.
    }
    throw new ShareRemoteFileError('download-http-status', { httpStatus: response.status });
  }
  if (maxBytes !== null) {
    const declared = declaredContentLength(response);
    if (declared !== null && declared > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // The failed response carries no bytes worth keeping.
      }
      throw new ShareRemoteFileError('download-too-large');
    }
  }
  try {
    const localWrites = markLocalWrites(target.writableStream());
    const writes = maxBytes === null ? localWrites : capWrites(localWrites, maxBytes);
    // A null body is an empty file, not an empty buffer: written empty matches
    // what the response actually carried.
    await (response.body ?? new Blob([]).stream()).pipeTo(writes);
  } catch (error) {
    try {
      await response.body?.cancel();
    } catch {
      // A failed pipe already released the stream, so nothing is left to cancel.
    }
    throw error;
  }
}

/**
 * The reason one transfer failure stands for, in the order that decides it: a
 * failure the module already typed, then a deadline the helper raised, then an
 * abort the transfer reports for itself (Expo cancels with
 * `FetchRequestCanceledException`, not the deadline error, so an abort with no
 * caller cancel is the deadline's own), then whatever the transport raised. A
 * caller's own abort never reaches here: it propagates unchanged.
 */
function classifyDownloadError(error: unknown): ShareRemoteFileError {
  if (error instanceof ShareRemoteFileError) {
    return error;
  }
  if (isRequestDeadlineError(error) || isAbortError(error)) {
    return new ShareRemoteFileError('download-timeout', { cause: error });
  }
  return new ShareRemoteFileError('download-network', { cause: error });
}

/**
 * Download `url` into the cache. A caller that knows its origin passes
 * `isAllowedUrl`; every other download is held to public HTTPS hosts. The
 * check covers the first URL and every redirect hop.
 */
export async function downloadRemoteFile({
  url,
  cacheDirectoryName,
  cacheFilename,
  deadlineMs = SHARE_DOWNLOAD_DEADLINE_MS,
  maxBytes = SHARE_DOWNLOAD_MAX_BYTES,
  isAllowedUrl = isPublicHttpsUrl,
  signal,
}: {
  url: string;
  cacheDirectoryName: string;
  cacheFilename: string;
  deadlineMs?: number;
  maxBytes?: number | null;
  isAllowedUrl?: (url: string) => boolean;
  signal?: AbortSignal;
}): Promise<MaterializedRemoteFile> {
  if (!isAllowedUrl(url)) {
    throw new ShareRemoteFileError('download-url-blocked');
  }
  const directory = new Directory(Paths.cache, cacheDirectoryName);
  const destination = new File(directory, cacheFilename);
  // The transfer writes its own file and only a completed one is moved onto the
  // destination: a failure can never truncate the copy an earlier share (or an
  // open preview) already handed to a receiving app under the same name.
  // The token keeps two attempts for one name apart even inside one millisecond.
  const attempt = new File(
    directory,
    tokenizedFilename(cacheFilename, nextTransferToken(), '.part-')
  );
  try {
    directory.create({ idempotent: true, intermediates: true });
    // Created before the request: iOS refuses to open a file that does not
    // exist and neither platform truncates on open, so a fresh empty file is
    // the only way the stream starts without a leftover tail.
    attempt.create({ intermediates: true, overwrite: true });
    // Registered as soon as it exists: the reaper is the only cleanup left for
    // an attempt this attempt's own delete cannot remove (a deadline reject
    // while the writable stream still holds the file, or a filesystem error).
    registerTempFile(attempt.uri);
  } catch (error) {
    deleteQuietly(attempt);
    throw new ShareRemoteFileError('download-failed', { cause: error });
  }

  try {
    await withDeadline(
      deadlineMs,
      async deadlineSignal => {
        await fetchIntoFile({
          url,
          target: attempt,
          signal: deadlineSignal,
          maxBytes,
          isAllowedUrl,
        });
      },
      signal
    );
  } catch (error) {
    deleteQuietly(attempt);
    // A caller's own cancel is not a download verdict: hand its reason back
    // unchanged so the surface that cancelled can tell why it did.
    if (signal?.aborted === true) {
      throw error === signal.reason ? error : signal.reason;
    }
    throw classifyDownloadError(error);
  }

  try {
    await attempt.move(destination, { overwrite: true });
    // Re-key the attempt's entry: it names a file that no longer exists, and
    // the copy a caller previews without sharing needs one of its own to be
    // reaped without leaving a dead `.part-` entry behind.
    replaceTempFile(attempt.uri, destination.uri);
  } catch (error) {
    // Local work, not the transport: the fetched bytes are useless if they
    // cannot be placed, and the destination keeps whatever it held.
    deleteQuietly(attempt);
    throw new ShareRemoteFileError('download-failed', { cause: error });
  }

  return {
    uri: destination.uri,
    delete: () => {
      destination.delete();
    },
  };
}

export async function shareLocalFile(
  localUri: string,
  options?: { mimeType?: string }
): Promise<ShareCancelled | undefined> {
  const epoch = currentAuthEpoch();
  if (!isShareFenceCurrent(epoch)) {
    // The caller owns the file: a borrowed attachment must survive the
    // account change, and an owned copy is cleaned up by the code that
    // materialized it.
    return 'cancelled';
  }
  const available = await Sharing.isAvailableAsync();
  if (!isShareFenceCurrent(epoch)) {
    return 'cancelled';
  }
  if (!available) {
    throw new ShareRemoteFileError('sharing-unavailable');
  }

  await Sharing.shareAsync(
    localUri,
    options?.mimeType ? { mimeType: options.mimeType } : undefined
  );
  return undefined;
}

export async function shareMaterializedRemoteFile(
  file: MaterializedRemoteFile,
  shareFile:
    | ((uri: string) => Promise<ShareCancelled | undefined>)
    | ((uri: string) => Promise<void>) = shareLocalFile
): Promise<ShareCancelled | undefined> {
  if (!isShareFenceCurrent(currentAuthEpoch())) {
    deleteMaterializedQuietly(file);
    return 'cancelled';
  }
  try {
    const outcome = await shareFile(file.uri);
    if (outcome === 'cancelled') {
      deleteMaterializedQuietly(file);
      return 'cancelled';
    }
  } catch (error) {
    // Nothing consumed the copy on the failure path, so drop it now, but never
    // let a cleanup failure replace the original share error.
    deleteMaterializedQuietly(file);
    throw error;
  }
  // `shareAsync` resolves when the share sheet closes, not when the
  // receiving app finished reading the uri (Android hands the target a
  // lazily-read content:// uri). Deleting here truncates that read, so the
  // copy goes to the TTL reap instead.
  registerTempFile(file.uri);
  return undefined;
}

export async function shareRemoteFile({
  url,
  cacheDirectoryName,
  cacheKey,
  filename,
  deadlineMs,
  maxBytes,
  isAllowedUrl,
  signal,
}: {
  url: string;
  cacheDirectoryName: string;
  cacheKey: string;
  filename: string;
  deadlineMs?: number;
  maxBytes?: number | null;
  isAllowedUrl?: (url: string) => boolean;
  signal?: AbortSignal;
}): Promise<ShareCancelled | undefined> {
  const epoch = currentAuthEpoch();
  if (!isShareFenceCurrent(epoch)) {
    return 'cancelled';
  }
  // Every attempt keeps its own name: a second share of the same key must not
  // rewrite the file whose uri the first one already handed to a receiving app.
  const cacheFilename = tokenizedFilename(
    getSafeCacheFilename({ id: cacheKey, filename }),
    nextTransferToken(),
    '-'
  );
  const materialized = await downloadRemoteFile({
    url,
    cacheDirectoryName,
    cacheFilename,
    deadlineMs,
    maxBytes,
    isAllowedUrl,
    signal,
  });
  if (!isShareFenceCurrent(epoch)) {
    deleteMaterializedQuietly(materialized);
    return 'cancelled';
  }
  return shareMaterializedRemoteFile(materialized);
}

export function getSafeCacheFilename({ id, filename }: { id: string; filename: string }): string {
  const digest = sha256Hex(JSON.stringify([id, filename]));
  const safeId = truncateUtf8(safePathSegment(id), MAX_CACHE_ID_BYTES);
  const prefix = `${safeId}-${digest}-`;
  const filenameBudget = MAX_CACHE_FILENAME_BYTES - utf8ByteLength(prefix);

  if (filenameBudget <= 0) {
    return prefix;
  }

  return `${prefix}${truncateFilenameUtf8(safePathSegment(filename), filenameBudget)}`;
}

/** One process-wide counter, so two attempts in the same millisecond differ. */
let transferTokenCounter = 0;

function nextTransferToken(): string {
  transferTokenCounter += 1;
  return `${transferTokenCounter.toString(36)}${Date.now().toString(36)}`;
}

/**
 * `filename` with `infix + token` inserted before its extension, bounded to
 * the cache's filename budget. The stem gives up bytes, never the token: two
 * attempts for one name must stay distinct after truncation. An extension that
 * cannot fit beside the token is dropped rather than the token.
 */
function tokenizedFilename(filename: string, token: string, infix: string): string {
  const extension = getExtension(filename);
  const stem = extension.length > 0 ? filename.slice(0, -extension.length) : filename;
  const marker = `${infix}${token}`;
  const withExtension = `${marker}${extension}`;
  const suffix = utf8ByteLength(withExtension) > MAX_CACHE_FILENAME_BYTES ? marker : withExtension;
  const stemBudget = MAX_CACHE_FILENAME_BYTES - utf8ByteLength(suffix);
  return `${truncateUtf8(stem, Math.max(stemBudget, 0))}${suffix}`;
}

/** Best-effort delete of a materialized share copy; cleanup never masks the outcome. */
function deleteMaterializedQuietly(file: MaterializedRemoteFile): void {
  try {
    file.delete();
  } catch {
    // Best-effort: a cleanup failure must not mask the share outcome.
  }
}

function deleteQuietly(file: File): void {
  try {
    if (file.exists) {
      file.delete();
    }
  } catch {
    // The attempt is registered before its transfer, so the temp-file reap is
    // the cleanup that remains when this delete cannot run.
  }
}

function safePathSegment(value: string): string {
  const sanitized = value.trim().replaceAll(/[^a-zA-Z0-9._-]/g, '_');
  return sanitized.length > 0 ? sanitized : 'attachment';
}

/* eslint-disable no-bitwise -- FIPS 180-4 SHA-256 needs 32-bit rotates and additions */
/* oxlint-disable unicorn/number-literal-case -- oxfmt writes lowercase hex */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const textEncoder = new TextEncoder();

function rotateRight(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/** Synchronous FIPS 180-4 SHA-256 over the UTF-8 encoding of `input`. */
function sha256Hex(input: string): string {
  const bytes = textEncoder.encode(input);
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x1_0000_0000));
  view.setUint32(paddedLength - 4, bitLength >>> 0);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const words = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      words[index] = view.getUint32(offset + index * 4);
    }
    for (let index = 16; index < 64; index += 1) {
      const previous15 = words[index - 15] ?? 0;
      const previous2 = words[index - 2] ?? 0;
      const s0 = rotateRight(previous15, 7) ^ rotateRight(previous15, 18) ^ (previous15 >>> 3);
      const s1 = rotateRight(previous2, 17) ^ rotateRight(previous2, 19) ^ (previous2 >>> 10);
      words[index] = ((words[index - 16] ?? 0) + s0 + (words[index - 7] ?? 0) + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let index = 0; index < 64; index += 1) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + (SHA256_K[index] ?? 0) + (words[index] ?? 0)) >>> 0;
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(value => value.toString(16).padStart(8, '0'))
    .join('');
}
/* oxlint-enable unicorn/number-literal-case */
/* eslint-enable no-bitwise */

function getExtension(filename: string): string {
  const extensionStart = filename.lastIndexOf('.');
  if (extensionStart <= 0 || extensionStart === filename.length - 1) {
    return '';
  }

  return filename.slice(extensionStart);
}
