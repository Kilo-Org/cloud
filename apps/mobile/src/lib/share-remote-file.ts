/* eslint-disable max-lines -- one cohesive transfer module: redirect resolution, the byte cap, deadlines, and safe cache naming share the same failure contract */
import { withDeadline } from '@kilocode/event-service';
import { Directory, File, Paths } from 'expo-file-system';
import { fetch } from 'expo/fetch';
import * as Sharing from 'expo-sharing';

import { currentAuthEpoch, isCurrentAuthEpoch, subscribeAuthEpoch } from './auth/auth-epoch';
import { isSignOutActive, subscribeSignOutActive } from './auth/sign-out-state';
import { registerTempFile } from './temp-file-registry';
import { isAbortError, isRequestDeadlineError } from './telemetry/abort-classification';
import { resolveAllowedRedirectTarget } from './url-authority';
import { truncateUtf8, utf8ByteLength } from './utf8-utils';

const MAX_CACHE_FILENAME_BYTES = 255;

/** Default cap for one materialized remote file: 25 MiB. */
export const SHARE_DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024;

/** Redirect hops an allowlisted download follows before it is blocked. */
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

/** Captures the auth scope an operation belongs to, from its first step to its last. */
function captureShareScope(): () => boolean {
  const epoch = currentAuthEpoch();
  return () => isCurrentAuthEpoch(epoch) && !isSignOutActive();
}

const AUTH_SCOPE_CHANGED = new Error('share auth scope changed');
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

type ShareAbortFence = {
  signal: AbortSignal;
  isCurrent: () => boolean;
  isAuthCancelled: () => boolean;
  dispose: () => void;
};

/**
 * Combines a caller's abort signal with auth-scope changes using a plain
 * AbortController so it stays Hermes-safe (no AbortSignal.any/timeout).
 */
function createShareAbortFence(callerSignal?: AbortSignal): ShareAbortFence {
  const isCurrent = captureShareScope();
  const controller = new AbortController();
  let authCancelled = false;

  const cancelForAuthChange = () => {
    if (authCancelled || isCurrent()) {
      return;
    }
    authCancelled = true;
    if (!controller.signal.aborted) {
      controller.abort(AUTH_SCOPE_CHANGED);
    }
  };

  const disposers = [
    subscribeAuthEpoch(cancelForAuthChange),
    subscribeSignOutActive(cancelForAuthChange),
  ];
  if (callerSignal !== undefined) {
    const forwardCallerAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(callerSignal.reason);
      }
    };
    if (callerSignal.aborted) {
      forwardCallerAbort();
    } else {
      callerSignal.addEventListener('abort', forwardCallerAbort, { once: true });
      disposers.push(() => {
        callerSignal.removeEventListener('abort', forwardCallerAbort);
      });
    }
  }

  cancelForAuthChange();

  return {
    signal: controller.signal,
    isCurrent,
    isAuthCancelled: () => authCancelled,
    dispose: () => {
      for (const dispose of disposers) {
        dispose();
      }
    },
  };
}

/**
 * A copy of `sink` that reports a rejected write as `download-failed`. `pipeTo`
 * rejects with either end's error, so the sink is the only side that can say
 * the file itself could not be written — and it says so with the module's own
 * type, which classification then passes through untouched.
 */
function markLocalWrites(
  sink: WritableStream<Uint8Array>,
  signal: AbortSignal
): WritableStream<Uint8Array> {
  const writer = sink.getWriter();
  return new WritableStream<Uint8Array>({
    async write(chunk) {
      if (signal.aborted) {
        try {
          await writer.abort(signal.reason);
        } catch {
          // The transfer is already cancelled; release failure is cleanup-only.
        }
        throw signal.reason;
      }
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
 * Fetch `url`, following redirects only when an allowlist is present and each
 * hop stays allowed. A disallowed target or excessive redirect chain cancels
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
  isAllowedUrl: ((url: string) => boolean) | undefined;
  hop?: number;
}): Promise<Response> {
  const requestSignal = init.signal ?? undefined;
  if (isAborted(requestSignal)) {
    throw requestSignal?.reason;
  }
  const response = await fetch(
    url,
    isAllowedUrl === undefined ? init : { ...init, redirect: 'manual' }
  );
  if (isAllowedUrl === undefined) {
    return response;
  }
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
  if (isAborted(requestSignal)) {
    throw requestSignal?.reason;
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
  isAllowedUrl?: (url: string) => boolean;
}): Promise<void> {
  const response = await fetchAllowedResponse({ url, init: { signal }, isAllowedUrl });
  if (signal.aborted) {
    try {
      await response.body?.cancel();
    } catch {
      // Cancellation wins over cleanup failure.
    }
    throw signal.reason;
  }
  if (!response.ok) {
    // The caller keeps no bytes from a failed status, so release the body
    // rather than leaving the connection's stream unread.
    await response.body?.cancel();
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
    const localWrites = markLocalWrites(target.writableStream(), signal);
    const writes = maxBytes === null ? localWrites : capWrites(localWrites, maxBytes);
    // A null body is an empty file, not an empty buffer: written empty matches
    // what the response actually carried.
    await (response.body ?? new Blob([]).stream()).pipeTo(writes, { signal });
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

export async function downloadRemoteFile({
  url,
  cacheDirectoryName,
  cacheFilename,
  deadlineMs = SHARE_DOWNLOAD_DEADLINE_MS,
  maxBytes = SHARE_DOWNLOAD_MAX_BYTES,
  isAllowedUrl,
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
  if (isAllowedUrl !== undefined && !isAllowedUrl(url)) {
    throw new ShareRemoteFileError('download-url-blocked');
  }
  if (isAborted(signal)) {
    throw signal?.reason;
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
    if (isAborted(signal)) {
      throw error === signal?.reason ? error : signal?.reason;
    }
    throw classifyDownloadError(error);
  }

  try {
    if (isAborted(signal)) {
      deleteQuietly(attempt);
      throw signal?.reason;
    }
    await attempt.move(destination, { overwrite: true });
    if (isAborted(signal)) {
      deleteQuietly(destination);
      throw signal?.reason;
    }
  } catch (error) {
    // Local work, not the transport: the fetched bytes are useless if they
    // cannot be placed, and the destination keeps whatever it held. An abort
    // that raced the move still discards the completed copy.
    deleteQuietly(attempt);
    if (isAborted(signal)) {
      throw signal?.reason;
    }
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
): Promise<void> {
  const isCurrent = captureShareScope();
  if (!isCurrent()) {
    return;
  }

  try {
    const available = await Sharing.isAvailableAsync();
    if (!isCurrent()) {
      return;
    }
    if (!available) {
      throw new ShareRemoteFileError('sharing-unavailable');
    }
    if (!isCurrent()) {
      return;
    }

    await Sharing.shareAsync(
      localUri,
      options?.mimeType ? { mimeType: options.mimeType } : undefined
    );
    if (!isCurrent()) {
      return;
    }
  } catch (error) {
    if (!isCurrent()) {
      return;
    }
    throw error;
  }
}

export async function shareMaterializedRemoteFile(
  file: MaterializedRemoteFile,
  shareFile: (uri: string) => Promise<void> = shareLocalFile
): Promise<void> {
  const isCurrent = captureShareScope();
  if (!isCurrent()) {
    file.delete();
    return;
  }
  try {
    await shareFile(file.uri);
    if (!isCurrent()) {
      file.delete();
      return;
    }
    // `shareAsync` resolves when the share sheet closes, not when the
    // receiving app finished reading the uri (Android hands the target a
    // lazily-read content:// uri). Deleting here truncates that read, so the
    // copy goes to the TTL reap instead.
    registerTempFile(file.uri);
  } catch (error) {
    // Nothing consumed the copy on the failure path, so drop it now.
    file.delete();
    if (!isCurrent()) {
      return;
    }
    throw error;
  }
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
}): Promise<void> {
  const fence = createShareAbortFence(signal);
  try {
    if (!fence.isCurrent()) {
      return;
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
      signal: fence.signal,
    }).catch((error: unknown) => {
      if (fence.isAuthCancelled() || !fence.isCurrent()) {
        return null;
      }
      throw error;
    });
    if (materialized === null) {
      return;
    }
    if (fence.isAuthCancelled() || !fence.isCurrent()) {
      try {
        materialized.delete();
      } catch {
        // The copy is already gone; cancellation still resolves cleanly.
      }
      return;
    }
    await shareMaterializedRemoteFile(materialized);
  } finally {
    fence.dispose();
  }
}

export function getSafeCacheFilename({ id, filename }: { id: string; filename: string }): string {
  const prefix = `${safePathSegment(id)}-`;
  const filenameBudget = MAX_CACHE_FILENAME_BYTES - utf8ByteLength(prefix);

  if (filenameBudget <= 0) {
    return truncateUtf8(prefix, MAX_CACHE_FILENAME_BYTES);
  }

  return `${prefix}${boundFilenameSegment(safePathSegment(filename), filenameBudget)}`;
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

function boundFilenameSegment(filename: string, maxBytes: number): string {
  if (utf8ByteLength(filename) <= maxBytes) {
    return filename;
  }

  const extension = getExtension(filename);
  const extensionBytes = utf8ByteLength(extension);
  if (extension.length > 0 && extensionBytes < maxBytes) {
    const stem = filename.slice(0, -extension.length);
    const truncatedStem = truncateUtf8(stem, maxBytes - extensionBytes);
    if (truncatedStem.length > 0) {
      return `${truncatedStem}${extension}`;
    }
  }

  return truncateUtf8(filename, maxBytes);
}

function getExtension(filename: string): string {
  const extensionStart = filename.lastIndexOf('.');
  if (extensionStart <= 0 || extensionStart === filename.length - 1) {
    return '';
  }

  return filename.slice(extensionStart);
}
