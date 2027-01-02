/* eslint-disable max-lines -- the crawl reads the session tree, bounds and materializes bytes, and assembles the mirror entries as one cohesive module */
import { shouldEmitToolAttachment } from '@kilocode/cloud-agent-sdk';
import { type File } from 'expo-file-system';
import { fetch } from 'expo/fetch';

import { parseCloudAgentAttachmentUrl } from '@/components/agents/file-part-preview';
import {
  type ArtifactMirrorFile,
  type ArtifactMirrorSession,
  safeArtifactDisplayName,
  safeArtifactSessionName,
  uniqueArtifactDisplayNames,
} from '@/lib/artifacts/artifact-mirror-manifest';
import { base64DecodedByteLength, stripDataUrlBase64Prefix } from '@/lib/base64-data-url';
import { sessionDisplayTitle } from '@/lib/session-display-title';
import { trpcClient } from '@/lib/trpc';
import { isAllowedArtifactUrl, resolveAllowedRedirectTarget } from '@/lib/url-authority';
import { parseTimestamp } from '@/lib/utils';

/**
 * Reads the signed-in user's cloud-agent sessions and turns them into mirror
 * entries: the session rows, the file artifacts each session produced, and the
 * bytes those artifacts hold.
 *
 * The artifact predicate mirrors the live chat sink via the shared
 * `shouldEmitToolAttachment` rule so the mirror shows exactly the files the chat
 * shows: a top-level `file` part with a URL, and a completed `tool` part's
 * attachment when it is an image or came from `send_file`. Everything else
 * about the session (ordering, paging, byte eviction) is the caller's; this
 * module only reads and materializes.
 */

/** Sessions read in one list page. Matches the mobile history page size. */
export const MIRROR_SESSION_LIMIT = 50;

/** Largest artifact the mirror will hold; a bigger one is reported, not kept. */
export const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024;

/**
 * One total budget per artifact transfer, not a per-chunk idle timeout: the
 * largest artifact the mirror keeps ({@link MAX_ARTIFACT_BYTES}, 25 MB) has to
 * fit on a slow phone connection at roughly 700 kbps, and a transfer that
 * stalls still ends the run well inside one foreground session instead of
 * holding the cursor forever.
 */
export const ARTIFACT_DOWNLOAD_TIMEOUT_MS = 300_000;

/** Redirect hops a download follows before the artifact fails. */
const MAX_ARTIFACT_REDIRECTS = 5;

/**
 * Presign requests issued synchronously per batch. A page can hold hundreds of
 * attachments, and tRPC's batch link serializes every call in one synchronous
 * run into a single HTTP request whose URL grows with each call; keeping the
 * chunk bounded preserves coalescing without overflowing the URL limit.
 */
export const MAX_PRESIGN_BATCH_SIZE = 50;

/** Refresh a cached signed URL this long before its server-reported expiry. */
const PRESIGN_EXPIRY_MARGIN_MS = 60_000;

/** One artifact discovered in a session's stored messages. */
export type CrawledArtifact = {
  /** Agent-supplied filename, absent when the part carries none. */
  filename?: string;
  /** Part id, or `${partId}-${index}` for a later attachment on one tool part. */
  id: string;
  mime: string;
  /** Stored URL: a sandbox `file://` reference, a `data:` URL, or `http(s)`. */
  url: string;
};

/**
 * An artifact whose bytes were written: exactly the fields the mirror's
 * manifest records. The source `url` is deliberately absent — it can be a
 * `data:` URL carrying the whole payload, and nothing reads it back.
 */
export type MaterializedArtifact = {
  filename?: string;
  id: string;
  mime: string;
  size: number;
};

/**
 * Why an artifact attempt produced no bytes, in the two classes the mirror's
 * crawl state acts on differently.
 *
 * `terminal` cannot succeed on a later run of the same session revision: a
 * permanent status (401, 403, 404, 410), a presign that names a missing object,
 * an over-cap size, or a URL shape this module never fetches. `temporary` may
 * succeed later: a transport error, a timeout, a retryable status (408, 429,
 * 5xx), or a presign error that does not prove absence.
 */
type ArtifactMaterializeFailure =
  | { cause: 'missing'; kind: 'terminal'; status: number | null }
  | { cause: 'too-large'; kind: 'terminal'; status: null }
  | { kind: 'temporary'; status: number | null };

export type ArtifactMaterializeResult =
  | { ok: true; size: number }
  | { ok: false; reason: ArtifactMaterializeFailure };

/**
 * The statuses that name a definitive refusal or a missing object. Everything
 * else a response can answer is retried: 408 and 429 are explicitly retryable,
 * and a 5xx is the origin's own bad moment, not a fact about the artifact.
 */
const TERMINAL_STATUSES = new Set([401, 403, 404, 410]);

/** The failure one response status stands for. */
function failureForStatus(status: number): ArtifactMaterializeFailure {
  return TERMINAL_STATUSES.has(status)
    ? { cause: 'missing', kind: 'terminal', status }
    : { kind: 'temporary', status };
}

/**
 * A download address this module refused to fetch, or a status it will not
 * keep. Carries the classification so `materializeArtifact` never has to
 * re-derive it from a message.
 */
class ArtifactFetchFailure extends Error {
  readonly failure: ArtifactMaterializeFailure;

  constructor(failure: ArtifactMaterializeFailure) {
    super(
      failure.kind === 'terminal'
        ? `Artifact download refused permanently (${failure.cause})`
        : `Artifact download failed with status ${failure.status ?? 'unknown'}`
    );
    this.name = 'ArtifactFetchFailure';
    this.failure = failure;
  }
}

/** A session row reduced to the fields the mirror's index needs. */
export type MirrorSessionRow = {
  id: string;
  title: string | null;
  updatedAt: string;
};

export type MirrorSessionPage = {
  nextCursor: string | null;
  sessions: MirrorSessionRow[];
};

export type MirrorMessagePage = {
  messages: unknown[];
  /** The next page's cursor, or the unchanged input cursor after a failure. */
  nextCursor: string | null;
  /**
   * Set when the worker returned a typed failure instead of a page: `retryable`
   * for a transient read issue, `terminal` for a stored history the worker
   * cannot page at all (`invalid_data`, `too_large`). It has to be read before
   * `nextCursor`: a failure carries no messages and no cursor of its own, so an
   * empty `messages` array from one is not the end of a session.
   */
  failure: 'retryable' | 'terminal' | null;
};

type SessionListQueryResult = Awaited<ReturnType<typeof trpcClient.cliSessionsV2.list.query>>;

/** A listed session row, cut down to the fields the mirror's index reads. */
type ArtifactSessionRow = Pick<
  SessionListQueryResult['cliSessions'][number],
  'session_id' | 'title' | 'updated_at'
>;

type ArtifactSessionListPage = {
  cliSessions: ArtifactSessionRow[];
  nextCursor: string | null;
};

/**
 * The page variant of a session's stored history, plus the typed failure
 * variants (`retryable_failure` | `too_large` | `invalid_data`) the crawl
 * surfaces on {@link MirrorMessagePage.failure} instead of paging past.
 * Declared here as the crawl's read model; the tRPC call in
 * {@link DEFAULT_DEPS} is what supplies the real one.
 */
type ArtifactMessageHistoryPage = {
  messages: unknown[];
  nextCursor: string | null;
};

type ArtifactMessageHistoryFailure = { kind: string };

type ArtifactSessionMessagesPage = {
  history: ArtifactMessageHistoryPage | ArtifactMessageHistoryFailure | null;
};

/**
 * The tRPC and filesystem work the crawl performs, injected so the whole crawl
 * runs in a unit test. Production callers omit it and get the real clients.
 */
export type ArtifactCrawlDeps = {
  downloadFile: (url: string, target: File) => Promise<File>;
  getSessionMessagesPage: (input: {
    cursor?: string;
    session_id: string;
  }) => Promise<ArtifactSessionMessagesPage>;
  listSessions: (input: {
    cursor?: string;
    limit: number;
    orderBy: 'updated_at';
  }) => Promise<ArtifactSessionListPage>;
  presignAttachmentDownload: (input: {
    filename: string;
    messageUuid: string;
  }) => Promise<{ expiresAt?: string; signedUrl: string }>;
};

/* eslint-disable @typescript-eslint/promise-function-async -- production passthroughs hand the tRPC/File promise back untouched */
const DEFAULT_DEPS: ArtifactCrawlDeps = {
  downloadFile: downloadAllowedArtifact,
  getSessionMessagesPage: input => trpcClient.cliSessionsV2.getSessionMessagesPage.query(input),
  listSessions: input => trpcClient.cliSessionsV2.list.query(input),
  presignAttachmentDownload: input =>
    trpcClient.cloudAgentNext.getAttachmentDownloadUrl.mutate(input),
};
/* eslint-enable @typescript-eslint/promise-function-async */

/**
 * Arm a deadline on `controller`: after `ms` the request it was given to is
 * aborted. The returned function cancels the timer, so the caller clears it on
 * every exit and no timer outlives the request it bounds.
 */
function abortAfter(controller: AbortController, ms: number): () => void {
  const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
    controller.abort();
  }, ms);
  return () => {
    clearTimeout(timer);
  };
}

/**
 * Settle with `work`, or reject as soon as `signal` aborts. `fetch` rejects a
 * pending request on abort, but a stream read or write it feeds takes no signal,
 * and a request whose transport ignores the abort would otherwise hang the
 * deadline. So the deadline is enforced here on the promise, not left to the
 * transport. The side that loses the race is abandoned, so its rejection is
 * kept handled, and the abort listener is removed once the race settles.
 */
async function raceAgainstAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
  message: string
): Promise<T> {
  const settled = Promise.withResolvers<T>();
  function settleWithError(error: unknown): void {
    settled.reject(error instanceof Error ? error : new Error(message));
  }
  // The work's own outcome, whichever it is: this helper only adds the deadline,
  // so a resolution and a rejection both pass through untouched. Awaiting here
  // keeps both failures handled, including the transfer the deadline abandoned.
  async function forwardWork(): Promise<void> {
    try {
      settled.resolve(await work);
    } catch (error) {
      settleWithError(error);
    }
  }
  function onAbort(): void {
    settleWithError(new Error(message));
  }
  // No await between the check and the listener, so an abort cannot be missed.
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  void forwardWork();
  try {
    return await settled.promise;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Issue a GET to the origin the artifact came from: `url` is either one
 * {@link isAllowedArtifactUrl} accepted or the signed URL the presign call just
 * returned for the caller's own message, and each redirect the response answers
 * with is adjudicated by {@link resolveAllowedRedirectTarget} before it is
 * followed.
 * Null means the artifact is not fetched; every request in the chain then names
 * a host the allowlist covers.
 */
async function fetchAllowedArtifact(
  url: string,
  init: RequestInit,
  hop = 0
): Promise<Response | null> {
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
    hop < MAX_ARTIFACT_REDIRECTS
      ? resolveAllowedRedirectTarget(url, response.headers.get('location'))
      : null;
  try {
    await response.body?.cancel();
  } catch {
    // The redirect carries no bytes worth keeping; the redirect verdict still wins.
  }
  return next === null ? null : fetchAllowedArtifact(next, init, hop + 1);
}

/**
 * Start a stream teardown without waiting for it. A transport that ignores
 * `cancel()`, or a sink that never runs `abort()`, must not hold a lost
 * deadline open, so the release is detached and its rejection swallowed: the
 * transfer's own failure is what the caller has to see.
 */
function releaseQuietly(release: Promise<unknown>): void {
  void (async () => {
    try {
      await release;
    } catch {
      // The stream is left as its transport ended it.
    }
  })();
}

const ARTIFACT_TIMEOUT_MESSAGE = 'Artifact download timed out';

/** Read the signal through a call so the type checker does not assume it stays false across awaits. */
function isAbortRequested(signal: AbortSignal): boolean {
  return signal.aborted;
}

/**
 * Move one response body into one write stream, releasing both ends on any
 * failure. The two ends are owned here — a reader and a writer acquired
 * explicitly — rather than handed to `pipeTo`, which takes no signal: a pipe
 * raced against the deadline stays locked after the race is lost, so the
 * abandoned transfer could neither cancel the body nor abort the file handle,
 * and the stall this bounds would hold the file open. Reading and writing in
 * this loop lets each step settle against the abort, and lets the failure path
 * below release both ends itself.
 *
 * Release never waits: a transport that ignores `cancel()` must not keep the
 * deadline open, so the teardown promises are started and their rejections
 * swallowed. Both locks are dropped afterwards, so a later attempt can reuse the
 * streams and no release outlives the transfer.
 *
 * The declared length is the origin's claim, so the received bytes are counted
 * here: the chunk that passes {@link MAX_ARTIFACT_BYTES} is never written.
 */
async function pumpArtifactBody(
  body: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
  signal: AbortSignal
): Promise<void> {
  const reader = body.getReader();
  const writer = destination.getWriter();
  try {
    // The whole transfer shares one deadline: race the sequential pump against
    // the signal once instead of allocating a race and abort listener per chunk.
    // Each awaited step still checks the signal so a late settlement cannot
    // continue writing or closing after the deadline abandoned the transfer.
    await raceAgainstAbort(
      (async () => {
        let received = 0;
        for (;;) {
          if (isAbortRequested(signal)) {
            throw new Error(ARTIFACT_TIMEOUT_MESSAGE);
          }
          // eslint-disable-next-line no-await-in-loop -- a stream is read one chunk after the previous one, which is the whole point
          const { done, value } = await reader.read();
          if (isAbortRequested(signal)) {
            throw new Error(ARTIFACT_TIMEOUT_MESSAGE);
          }
          if (done) {
            break;
          }
          received += value.byteLength;
          if (received > MAX_ARTIFACT_BYTES) {
            throw new ArtifactFetchFailure({ cause: 'too-large', kind: 'terminal', status: null });
          }
          // eslint-disable-next-line no-await-in-loop -- a chunk is written only after it fits the cap, so an oversized body never reaches disk
          await writer.write(value);
          if (isAbortRequested(signal)) {
            throw new Error(ARTIFACT_TIMEOUT_MESSAGE);
          }
        }
        if (isAbortRequested(signal)) {
          throw new Error(ARTIFACT_TIMEOUT_MESSAGE);
        }
        await writer.close();
        if (isAbortRequested(signal)) {
          throw new Error(ARTIFACT_TIMEOUT_MESSAGE);
        }
      })(),
      signal,
      ARTIFACT_TIMEOUT_MESSAGE
    );
  } catch (error) {
    // A transfer the deadline raced out has nothing observing its other side, so
    // both ends are released here. Neither release is awaited: the file handle
    // must come back even from a transport that never answers, and the original
    // failure is what the caller must see.
    releaseQuietly(reader.cancel());
    releaseQuietly(writer.abort());
    throw error;
  } finally {
    releaseLockQuietly(reader);
    releaseLockQuietly(writer);
  }
}

/**
 * Drop a reader's or writer's lock so the stream can be used again. A stream
 * still tearing down after the deadline may refuse the release; the lock then
 * belongs to the abandoned stream, and nothing the caller does with it, so a
 * refusal must not raise over the transfer's own failure.
 */
function releaseLockQuietly(lock: { releaseLock: () => void }): void {
  try {
    lock.releaseLock();
  } catch {
    // The lock stays with the abandoned stream.
  }
}

/**
 * Download an allowed artifact URL into `target`, following only redirects that
 * stay on the allowed origins; a refused hop leaves no bytes behind. The body
 * streams through the file handle one chunk at a time, so a download never sits
 * in memory whole, and {@link pumpArtifactBody} owns both ends of the transfer
 * so every failure releases the file handle as well as the body.
 *
 * The whole transfer — headers and body — is bounded by
 * {@link ARTIFACT_DOWNLOAD_TIMEOUT_MS} through one controller whose signal
 * reaches every redirect hop and every step of the pump. An aborted transfer
 * carries no response status, so {@link materializeArtifact} reads it as a
 * temporary failure and the artifact is retried on the next run instead of
 * stalling the cursor forever.
 */
async function downloadAllowedArtifact(url: string, target: File): Promise<File> {
  const controller = new AbortController();
  const clearDeadline = abortAfter(controller, ARTIFACT_DOWNLOAD_TIMEOUT_MS);
  // A body this function still owes a release for: set once the status is kept
  // and cleared as soon as the pump owns it. The pump releases its own ends, so
  // only a body no pump acquired is left to the catch below.
  let unattachedBody: ReadableStream<Uint8Array> | null = null;
  try {
    const response = await raceAgainstAbort(
      fetchAllowedArtifact(url, { method: 'GET', signal: controller.signal }),
      controller.signal,
      'Artifact download timed out'
    );
    if (response === null) {
      // A refused hop or an address the allowlist never admitted: the mirror will
      // never fetch this shape, so no later run can succeed for it.
      throw new ArtifactFetchFailure({ cause: 'missing', kind: 'terminal', status: null });
    }
    if (!response.ok) {
      // The caller keeps no bytes from a failed status, so release the body rather
      // than leaving the connection's stream unread. The release is detached: a
      // transport that ignores `cancel()` must not hold the deadline open past
      // the failure it caused.
      if (response.body !== null) {
        releaseQuietly(response.body.cancel());
      }
      throw new ArtifactFetchFailure(failureForStatus(response.status));
    }
    const body = response.body ?? new Blob([]).stream();
    unattachedBody = body;
    const declaredHeader = response.headers.get('content-length');
    if (declaredHeader !== null && /^\d+$/.test(declaredHeader)) {
      const declared = Number(declaredHeader);
      if (Number.isSafeInteger(declared) && declared > MAX_ARTIFACT_BYTES) {
        throw new ArtifactFetchFailure({ cause: 'too-large', kind: 'terminal', status: null });
      }
    }
    // `writableStream()` opens a write-only handle: iOS throws when the file does
    // not exist, and neither platform truncates there. Creating it first makes
    // the staging path a fresh empty file, so a leftover of the same name cannot
    // leave a tail behind the new bytes.
    target.create({ intermediates: true, overwrite: true });
    const destination = target.writableStream();
    // Both ends are acquired, so the pump takes the body over from here: it
    // aborts the destination and cancels the body itself, and no failed transfer
    // is left holding the file handle.
    unattachedBody = null;
    await pumpArtifactBody(body, destination, controller.signal);
    return target;
  } catch (error) {
    // A body no pump acquired has never been read, so release it here. A transport
    // that ignores cancel must not keep this failure waiting, so the release is
    // started and not awaited, and its rejection is swallowed.
    if (unattachedBody !== null) {
      releaseQuietly(unattachedBody.cancel());
    }
    controller.abort();
    deleteQuietly(target);
    throw error;
  } finally {
    clearDeadline();
  }
}

// `messages` comes off tRPC as a trusted-shaped but statically unknown payload,
// so the walk asserts each level once instead of re-parsing the shared contract.
// A field the schema guarantees (id, mime, type, url) is asserted present; a
// genuinely optional one (filename, state, attachments) stays optional.
type LooseAttachment = { filename?: string; mime: string; url: string };
type LooseToolState = { attachments?: LooseAttachment[]; status: string };
type LoosePart = {
  filename?: string;
  id: string;
  mime: string;
  state?: LooseToolState;
  tool?: string;
  type: string;
  url?: string;
};
type LooseMessage = { parts?: LoosePart[] };

/**
 * Walk stored session messages and collect the artifacts the mirror should
 * show. Mirrors the live sink's predicate via `shouldEmitToolAttachment`.
 */
export function extractSessionArtifacts(messages: unknown[]): CrawledArtifact[] {
  const artifacts: CrawledArtifact[] = [];
  for (const message of messages) {
    for (const part of loosePartsOf(message)) {
      collectPartArtifacts(part, artifacts);
    }
  }
  return artifacts;
}

/**
 * Read one message's parts. An absent part list (and a non-object message) is
 * an empty list rather than an error: stored history may hold either.
 */
function loosePartsOf(message: unknown): LoosePart[] {
  if (!message) {
    return [];
  }
  const parts = (message as LooseMessage).parts;
  return Array.isArray(parts) ? parts : [];
}

/**
 * Write one artifact's bytes into `target` and report its size. An artifact
 * over {@link MAX_ARTIFACT_BYTES} is rejected from its declared length before
 * the target is created, and from the received bytes while streaming. A
 * custom `downloadFile` that returns an oversized file is still rejected here.
 * Never throws: one unreachable artifact must not end the run, and a temporary
 * failure is retried by the next run.
 */
export async function materializeArtifact(
  artifact: CrawledArtifact,
  target: File,
  deps?: Partial<ArtifactCrawlDeps>
): Promise<ArtifactMaterializeResult> {
  if (artifact.url.startsWith('data:')) {
    return writeDataUrlArtifact(artifact, target);
  }

  const resolved = resolveDeps(deps);
  const downloadUrl = await resolveDownloadUrl(artifact.url, resolved);
  if ('failure' in downloadUrl) {
    return { ok: false, reason: downloadUrl.failure };
  }

  try {
    const downloaded = await resolved.downloadFile(downloadUrl.url, target);
    if (downloaded.size > MAX_ARTIFACT_BYTES) {
      deleteQuietly(target);
      return { ok: false, reason: { cause: 'too-large', kind: 'terminal', status: null } };
    }
    return { ok: true, size: downloaded.size };
  } catch (error) {
    // The status is a fact about the artifact when it is a definitive refusal or
    // a missing object, and a moment of the origin's time otherwise. A failure
    // that carries no classification is the transport's: retry it.
    return {
      ok: false,
      reason:
        error instanceof ArtifactFetchFailure ? error.failure : { kind: 'temporary', status: null },
    };
  }
}

/** One page of the signed-in user's sessions, newest first. */
export async function listSessionPage(
  input: { cursor?: string | null },
  deps?: Partial<ArtifactCrawlDeps>
): Promise<MirrorSessionPage> {
  const cursor = input.cursor ?? undefined;
  const result = await resolveDeps(deps).listSessions({
    limit: MIRROR_SESSION_LIMIT,
    orderBy: 'updated_at',
    ...(cursor ? { cursor } : {}),
  });
  return {
    nextCursor: result.nextCursor,
    sessions: result.cliSessions.map(row => ({
      id: row.session_id,
      title: row.title,
      updatedAt: row.updated_at,
    })),
  };
}

/**
 * One page of a session's stored messages. A typed failure variant yields no
 * messages and returns the cursor it was given, and says so on `failure`: the
 * caller can then tell a failed page from a session that truly ended, and retry
 * the same page instead of recording the session as crawled.
 */
export async function fetchSessionMessagesPage(
  input: { cursor?: string | null; sessionId: string },
  deps?: Partial<ArtifactCrawlDeps>
): Promise<MirrorMessagePage> {
  const cursor = input.cursor ?? undefined;
  const result = await resolveDeps(deps).getSessionMessagesPage({
    session_id: input.sessionId,
    ...(cursor ? { cursor } : {}),
  });

  const history = result.history;
  if (history !== null && 'messages' in history) {
    return { failure: null, messages: history.messages, nextCursor: history.nextCursor };
  }
  if (history === null) {
    // A session with no stored history at all is a real empty page, not a
    // failure: the run may record it as crawled.
    return { failure: null, messages: [], nextCursor: null };
  }
  return {
    failure: history.kind === 'retryable_failure' ? 'retryable' : 'terminal',
    messages: [],
    nextCursor: cursor ?? null,
  };
}

/**
 * Assemble the mirror's session entries. A session keeps its folder even with
 * no files. Its label is sanitized ({@link safeArtifactSessionName}) rather than
 * taken verbatim: the title is free text, and both file browsers need one
 * non-empty path component, with `Session <id>` as the fallback. The title is
 * first gated through {@link sessionDisplayTitle}, so a row still carrying the
 * backend's `New session - <ISO>` placeholder gets the fallback label instead
 * of the machine string the app itself would never paint. Duplicate filenames
 * within a session are disambiguated by {@link uniqueArtifactDisplayNames}, so
 * the browser shows one row per artifact.
 */
export function buildSessionArtifacts(
  sessions: MirrorSessionRow[],
  artifactsBySession: ReadonlyMap<string, MaterializedArtifact[]>
): ArtifactMirrorSession[] {
  return sessions.map(session => ({
    id: session.id,
    title: safeArtifactSessionName({
      id: session.id,
      title: sessionDisplayTitle(session.title) ?? null,
    }),
    updatedAt: session.updatedAt,
    files: uniqueArtifactDisplayNames(
      (artifactsBySession.get(session.id) ?? []).map(artifact => toMirrorFile(artifact))
    ),
  }));
}

function resolveDeps(deps?: Partial<ArtifactCrawlDeps>): ArtifactCrawlDeps {
  return { ...DEFAULT_DEPS, ...deps };
}

type PresignAttachmentInput = Parameters<ArtifactCrawlDeps['presignAttachmentDownload']>[0];
type PresignResult = { expiresAt?: string; signedUrl: string };
type PresignOutcome = { ok: true; value: PresignResult } | { ok: false; reason: unknown };

export type PresignArtifactDownloadsOptions = {
  /**
   * Maximum unique presigns issued in one synchronous chunk. Called before each
   * chunk so a caller can narrow the batch to what the run can still attempt.
   * Clamped to [1, {@link MAX_PRESIGN_BATCH_SIZE}].
   */
  chunkSize?: () => number;
  /** Stop starting new presign chunks when the run's auth/sign-out fence trips. */
  shouldContinue?: () => boolean;
};

function presignKey(input: { filename: string; messageUuid: string }): string {
  return `${input.messageUuid}\0${input.filename}`;
}

/** True when a cached presigned URL has lapsed or is about to lapse. */
function isPresignExpired(result: PresignResult, now: number): boolean {
  if (result.expiresAt === undefined) {
    return false;
  }
  const expiresAt = parseTimestamp(result.expiresAt).getTime();
  return !Number.isFinite(expiresAt) || expiresAt - now <= PRESIGN_EXPIRY_MARGIN_MS;
}

/**
 * Start one presign call and keep both its fulfilment and rejection as data, so
 * each artifact settles independently and a rejected sibling never breaks the
 * batch. Synchronous throws are captured the same way as asynchronous ones.
 */
async function settlePresign(call: () => Promise<PresignResult>): Promise<PresignOutcome> {
  try {
    const value = await call();
    return { ok: true, value };
  } catch (error) {
    return { ok: false, reason: error };
  }
}

/**
 * Resolve sandbox attachment downloads for a page ahead of the download workers.
 *
 * tRPC's httpBatchLink coalesces calls issued in the same synchronous turn, so
 * issuing a chunk of unique sandbox presigns at once turns per-artifact
 * presigns into one HTTP batch request per chunk instead of one round trip per
 * download slot. Chunks are fetched lazily as workers reach them, so when the
 * run's byte budget defers most of a page the deferred candidates are never
 * presigned. Repeated references to the same `(messageUuid, filename)` pair
 * share one call. The returned deps reuse each settled result, rethrow the
 * original rejection reason so `resolveDownloadUrl` keeps classifying
 * `NOT_FOUND` as terminal and other failures as temporary, and refresh a
 * cached URL whose server-reported `expiresAt` is due. When nothing needs
 * presigning the input deps are returned unchanged.
 */
export async function presignArtifactDownloads<T extends Partial<ArtifactCrawlDeps>>(
  artifacts: readonly CrawledArtifact[],
  deps: T,
  options: PresignArtifactDownloadsOptions = {}
): Promise<T> {
  const requests: { key: string; input: PresignAttachmentInput }[] = [];
  const seen = new Set<string>();
  for (const artifact of artifacts) {
    const ref = artifact.url.startsWith('data:')
      ? null
      : parseCloudAgentAttachmentUrl(artifact.url);
    if (ref) {
      const key = presignKey(ref);
      if (!seen.has(key)) {
        seen.add(key);
        requests.push({
          input: { filename: ref.filename, messageUuid: ref.messageUuid },
          key,
        });
      }
    }
  }
  if (requests.length === 0) {
    return deps;
  }

  const presign = resolveDeps(deps).presignAttachmentDownload;
  const outcomes = new Map<string, Promise<PresignOutcome>>();
  let nextStart = 0;

  function abortIfFenced(): void {
    if (options.shouldContinue && !options.shouldContinue()) {
      throw new Error('Artifact presign aborted');
    }
  }

  function startNextChunk(): Promise<PresignOutcome>[] | null {
    if (options.shouldContinue && !options.shouldContinue()) {
      return null;
    }
    const requested = options.chunkSize?.() ?? MAX_PRESIGN_BATCH_SIZE;
    const size =
      Number.isFinite(requested) && requested >= 1
        ? Math.min(MAX_PRESIGN_BATCH_SIZE, Math.floor(requested))
        : 1;
    const chunk = requests.slice(nextStart, nextStart + size);
    nextStart += chunk.length;
    const pending: Promise<PresignOutcome>[] = [];
    for (const request of chunk) {
      const outcome = settlePresign(() => presign(request.input));
      outcomes.set(request.key, outcome);
      pending.push(outcome);
    }
    return pending;
  }

  // Issue the first chunk up front so a page within one batch pays one round
  // trip before downloads start; later chunks are requested lazily so deferred
  // candidates do not spend presign mutations.
  const firstChunk = startNextChunk();
  if (firstChunk === null) {
    return deps;
  }
  await Promise.all(firstChunk);

  async function outcomeFor(
    key: string,
    input: PresignAttachmentInput
  ): Promise<{ cached: Promise<PresignOutcome> | null; outcome: PresignOutcome }> {
    let cached = outcomes.get(key);
    if (cached === undefined) {
      if (!seen.has(key)) {
        abortIfFenced();
        return { cached: null, outcome: await settlePresign(() => presign(input)) };
      }
      while (cached === undefined && nextStart < requests.length) {
        const pending = startNextChunk();
        if (pending === null) {
          throw new Error('Artifact presign aborted');
        }
        // eslint-disable-next-line no-await-in-loop -- each chunk is one batch request and must settle before the next starts
        await Promise.all(pending);
        cached = outcomes.get(key);
      }
    }
    if (cached === undefined) {
      abortIfFenced();
      return { cached: null, outcome: await settlePresign(() => presign(input)) };
    }
    return { cached, outcome: await cached };
  }

  const presignAttachmentDownload: ArtifactCrawlDeps['presignAttachmentDownload'] = async input => {
    const key = presignKey(input);
    let refreshed = false;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- an expired cached URL refreshes once before returning
      const { cached, outcome } = await outcomeFor(key, input);
      // The fence can trip while a cached, chunked, or fallback presign is
      // pending; never hand a URL to the caller after that point.
      abortIfFenced();
      if (!outcome.ok) {
        throw outcome.reason;
      }
      if (!isPresignExpired(outcome.value, Date.now()) || refreshed) {
        return outcome.value;
      }
      refreshed = true;
      abortIfFenced();
      if (cached !== null && outcomes.get(key) === cached) {
        outcomes.set(
          key,
          settlePresign(() => presign(input))
        );
      }
    }
  };
  return { ...deps, presignAttachmentDownload };
}

/**
 * Turn a stored URL into something downloadable: presign a sandbox reference,
 * accept a URL on the artifact storage origin family, and report any other value
 * as terminal. Those other values name a shape this module never fetches, so no
 * later run can materialize them.
 *
 * A failed presign is usually the moment's fault, not the artifact's: signing a
 * key proves nothing about whether the object exists, so it stays temporary. The
 * exception is the backend saying the attachment is absent, which is the same
 * fact a 404 on the GET would report.
 */
async function resolveDownloadUrl(
  url: string,
  deps: ArtifactCrawlDeps
): Promise<{ url: string } | { failure: ArtifactMaterializeFailure }> {
  const ref = parseCloudAgentAttachmentUrl(url);
  if (ref) {
    try {
      const signed = await deps.presignAttachmentDownload({
        filename: ref.filename,
        messageUuid: ref.messageUuid,
      });
      return { url: signed.signedUrl };
    } catch (error) {
      // A tRPC client error carries the server's code on `data.code`, the way
      // `classifyUploadFailure` reads the upload side of the same router.
      const code = (error as { data?: { code?: string } } | null)?.data?.code;
      return code === 'NOT_FOUND'
        ? { failure: { cause: 'missing', kind: 'terminal', status: null } }
        : { failure: { kind: 'temporary', status: null } };
    }
  }
  if (isAllowedArtifactUrl(url)) {
    return { url };
  }
  return { failure: { cause: 'missing', kind: 'terminal', status: null } };
}

function collectPartArtifacts(part: LoosePart, artifacts: CrawledArtifact[]): void {
  if (part.type === 'file') {
    if (part.url !== undefined && part.url !== '') {
      artifacts.push({
        id: part.id,
        mime: part.mime,
        ...(part.filename ? { filename: part.filename } : {}),
        url: part.url,
      });
    }
    return;
  }

  if (part.type !== 'tool' || part.state?.status !== 'completed') {
    return;
  }
  const attachments = part.state.attachments;
  if (!Array.isArray(attachments)) {
    return;
  }

  for (let index = 0; index < attachments.length; index += 1) {
    const attachment = attachments[index];
    if (attachment && attachment.url !== '' && keepsAttachment(part, attachment)) {
      artifacts.push({
        id: index === 0 ? part.id : `${part.id}-${index}`,
        mime: attachment.mime,
        ...(attachment.filename ? { filename: attachment.filename } : {}),
        url: attachment.url,
      });
    }
  }
}

function keepsAttachment(part: LoosePart, attachment: LooseAttachment): boolean {
  return shouldEmitToolAttachment(part.tool ?? '', attachment.mime);
}

async function writeDataUrlArtifact(
  artifact: CrawledArtifact,
  target: File
): Promise<ArtifactMaterializeResult> {
  const payload = stripDataUrlBase64Prefix(artifact.url, artifact.mime);
  if (payload === undefined) {
    // The payload shape is fixed in the stored message, so re-reading it cannot
    // produce a decodable one.
    return { ok: false, reason: { cause: 'missing', kind: 'terminal', status: null } };
  }
  const size = base64DecodedByteLength(payload);
  if (size > MAX_ARTIFACT_BYTES) {
    return { ok: false, reason: { cause: 'too-large', kind: 'terminal', status: null } };
  }
  try {
    await target.write(payload, { encoding: 'base64' });
  } catch {
    return { ok: false, reason: { kind: 'temporary', status: null } };
  }
  return { ok: true, size };
}

function toMirrorFile(artifact: MaterializedArtifact): ArtifactMirrorFile {
  return {
    id: artifact.id,
    name: safeArtifactDisplayName({
      id: artifact.id,
      name: artifact.filename ?? '',
      mime: artifact.mime,
    }),
    mime: artifact.mime,
    size: artifact.size,
  };
}

function deleteQuietly(file: File): void {
  try {
    file.delete();
  } catch {
    // The next run's prune removes an oversize file that could not be deleted.
  }
}
