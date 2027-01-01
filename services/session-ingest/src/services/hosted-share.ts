import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { projectPublicSharedSnapshot } from '@kilocode/session-ingest-contracts';
import {
  STS_SESSION_SYNC_SUMMARIES_READ,
  STS_SESSION_SYNC_TRANSCRIPT_READ,
} from '@kilocode/sts-contracts';
import {
  createSessionTranscriptClaims,
  encodeSessionTranscriptClaims,
  SESSION_TRANSCRIPT_CLAIMS_HEADER,
  SESSION_TRANSCRIPT_TOKEN_SCHEME,
  signSessionTranscriptToken,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { createSessionSyncInternalClient } from '@kilocode/worker-utils/session-sync-internal-client';
import { readStsToken, type StsBinding } from '@kilocode/worker-utils/sts-sender';
import {
  fetchNativeSnapshot,
  nativeSnapshotSessionSchema,
  projectNativeSnapshot,
  type NativeAssetReader,
  type NativeSnapshotSession,
} from '@kilocode/cloud-agent-sdk/native-sync-snapshot';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { stsBrokerProof, readSessionIngestSecret, type SessionIngestSecretsEnv } from '../secrets';

/**
 * The hosted half of a public Cloud Agent share: metadata from Session Sync's summary index and the
 * workspace manifest, and the transcript from Session Sync's native snapshot.
 *
 * A frozen share (`include_new_messages: false`) reads the snapshot as of the revision recorded when
 * the link was issued, so content committed after publication stays private. A live share reads the
 * current snapshot.
 */

const SESSION_SYNC_ORIGIN = 'https://session-sync';
const SESSION_SYNC_TRANSCRIPT_PATH = /^\/v1\/sessions\/[^/]+(?:\/entities|\/blobs\/[0-9a-f]{64})?$/;
/**
 * A public transcript read is anonymous, so it is bounded: the entity response is buffered and
 * projected in one Worker request, and the attachments it names are bounded separately. The read
 * also finishes inside the transcript credential's 60 s lifetime; aborting at 45 s leaves room for
 * clock skew and leaves the failure a closed read instead of a 401 on a later page.
 */
export const MAX_TRANSCRIPT_RESPONSE_BYTES = 8 * 1024 * 1024;
export const MAX_TRANSCRIPT_TOTAL_BYTES = 8 * 1024 * 1024;
export const MAX_TRANSCRIPT_SUBREQUESTS = 64;
const TRANSCRIPT_SNAPSHOT_DEADLINE_MS = 45_000;

class TranscriptReadBudget {
  private remainingBytes: number;
  private remainingRequests: number;
  private tripped = false;

  constructor(
    private readonly onExceeded: () => void,
    maxTotalBytes = MAX_TRANSCRIPT_TOTAL_BYTES,
    maxSubrequests = MAX_TRANSCRIPT_SUBREQUESTS
  ) {
    this.remainingBytes = maxTotalBytes;
    this.remainingRequests = maxSubrequests;
  }

  isExceeded(): boolean {
    return this.tripped;
  }

  consumeSubrequest(): void {
    if (this.tripped || this.remainingRequests <= 0) {
      this.tripped = true;
      this.onExceeded();
      throw Object.assign(new Error('The Session Sync transcript exceeded the subrequest limit'), {
        code: 'response_too_large',
      });
    }
    this.remainingRequests -= 1;
  }

  reserveBytes(bytes: number): void {
    if (this.tripped || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.remainingBytes) {
      this.tripped = true;
      this.remainingBytes = 0;
      this.onExceeded();
      throw Object.assign(
        new Error('The Session Sync transcript exceeded the aggregate size cap'),
        {
          code: 'response_too_large',
        }
      );
    }
    this.remainingBytes -= bytes;
  }

  releaseBytes(bytes: number): void {
    if (!this.tripped && bytes > 0) this.remainingBytes += bytes;
  }

  exceeded(): never {
    this.tripped = true;
    this.remainingBytes = 0;
    this.onExceeded();
    throw Object.assign(new Error('The Session Sync transcript exceeded the aggregate size cap'), {
      code: 'response_too_large',
    });
  }
}

export type HostedShareEnv = SessionIngestSecretsEnv & {
  SESSION_SYNC?: Fetcher;
  WORKER_ENV?: string;
};

export type HostedShareIdentity = {
  /** The Kilo session id, which is Session Sync's session id. */
  sessionId: string;
  userId: string;
  organizationId: string | null;
};

export type HostedShareTranscript =
  | { kind: 'snapshot'; body: string }
  | { kind: 'unavailable'; reason: 'revision_missing' | 'unconfigured' | 'read_failed' };

function mintsTokens(sts: HostedShareEnv['STS']): sts is StsBinding {
  return sts !== undefined && typeof (sts as { mintTokens?: unknown }).mintTokens === 'function';
}

/** The header-only credential Session Sync admits on its transcript read routes. */
type TranscriptCredential =
  | { kind: 'legacy'; token: string }
  | { kind: 'sts'; token: string; claimsHeader: string };

async function transcriptToken(
  env: HostedShareEnv,
  identity: HostedShareIdentity,
  ctx?: SecretsExecutionContext
): Promise<TranscriptCredential | null> {
  if (env.WORKER_ENV === 'production') {
    if (!mintsTokens(env.STS)) return null;
    const read = await readStsToken(
      env.STS,
      {
        audience: STS_SESSION_SYNC_TRANSCRIPT_READ.audience,
        scope: STS_SESSION_SYNC_TRANSCRIPT_READ.scope,
      },
      ctx,
      { brokerProof: stsBrokerProof(env) }
    );
    // A retryable STS outage and a denied mint both leave no credential: the caller answers its
    // existing `unavailable` share result and never falls back to the shared secret.
    if (read.kind !== 'token') return null;
    const claims = createSessionTranscriptClaims({
      ...identity,
      environment: env.WORKER_ENV,
      now: Math.floor(Date.now() / 1000),
    });
    return {
      kind: 'sts',
      token: read.token,
      claimsHeader: encodeSessionTranscriptClaims(claims),
    };
  }
  let secret: string;
  try {
    secret = await readSessionIngestSecret(env, 'NEXTAUTH_SECRET', ctx);
  } catch {
    return null;
  }
  if (!secret) return null;
  const token = await signSessionTranscriptToken(
    createSessionTranscriptClaims({
      ...identity,
      environment: env.WORKER_ENV,
      now: Math.floor(Date.now() / 1000),
    }),
    secret
  );
  return { kind: 'legacy', token };
}

type TranscriptFetch = (path: string, init?: RequestInit) => Promise<Response>;
type TranscriptRequest = <T>(
  path: string,
  init?: RequestInit,
  advertisedBytes?: number
) => Promise<T>;

function transcriptFetch(
  binding: Fetcher,
  credential: TranscriptCredential,
  budget?: TranscriptReadBudget
): TranscriptFetch {
  return async (path, init) => {
    if (!SESSION_SYNC_TRANSCRIPT_PATH.test(path.split('?')[0] ?? '')) {
      throw new Error('Unexpected Session Sync transcript path');
    }
    budget?.consumeSubrequest();
    const response = await binding.fetch(new URL(path, SESSION_SYNC_ORIGIN), {
      ...init,
      // The request carries a credential: a redirect target never receives it.
      redirect: 'manual',
      headers: {
        ...(init?.headers ?? {}),
        ...(credential.kind === 'legacy'
          ? { authorization: `${SESSION_TRANSCRIPT_TOKEN_SCHEME} ${credential.token}` }
          : {
              authorization: `Bearer ${credential.token}`,
              [SESSION_TRANSCRIPT_CLAIMS_HEADER]: credential.claimsHeader,
            }),
      },
    });
    const responseType: string = response.type;
    if (responseType === 'opaqueredirect' || (response.status >= 300 && response.status <= 399)) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('The Session Sync transcript request was redirected');
    }
    return response;
  };
}

async function readBudgetedStream(
  stream: ReadableStream<Uint8Array>,
  maxSingleBytes: number,
  budget: TranscriptReadBudget
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (budget.isExceeded()) {
        budget.exceeded();
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        throw new Error('Unexpected non-byte chunk in Session Sync transcript response');
      }
      if (value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxSingleBytes) {
        budget.exceeded();
      }
      // Charge every chunk against the shared aggregate budget before buffering so concurrent
      // JSON blob reads cannot collectively buffer multiples of MAX_TRANSCRIPT_TOTAL_BYTES.
      budget.reserveBytes(value.byteLength);
      chunks.push(value);
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function transcriptRequest(
  fetch: TranscriptFetch,
  budget?: TranscriptReadBudget
): TranscriptRequest {
  return async <T>(path: string, init?: RequestInit, advertisedBytes?: number): Promise<T> => {
    const response = await fetch(path, init);
    if (response.ok && advertisedBytes !== undefined) {
      if (response.body === null) {
        throw Object.assign(new Error('The Session Sync entity blob is missing a body'), {
          code: 'blob_hash_mismatch',
        });
      }
      let bytes: Uint8Array<ArrayBuffer>;
      if (budget === undefined) {
        const read = await readBoundedStream(response.body, advertisedBytes);
        if (!read.ok) {
          throw Object.assign(new Error('The Session Sync entity blob exceeds its size'), {
            code: 'blob_hash_mismatch',
          });
        }
        bytes = read.bytes;
      } else {
        bytes = await readBudgetedStream(
          response.body as ReadableStream<Uint8Array>,
          advertisedBytes,
          budget
        );
      }
      if (bytes.byteLength !== advertisedBytes) {
        throw Object.assign(new Error('The Session Sync entity blob does not match its size'), {
          code: 'blob_hash_mismatch',
        });
      }
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
      return JSON.parse(text) as T;
    }
    let text: string;
    if (response.body === null) {
      text = '';
    } else {
      let bytes: Uint8Array<ArrayBuffer>;
      if (budget === undefined) {
        const read = await readBoundedStream(response.body, MAX_TRANSCRIPT_RESPONSE_BYTES);
        if (!read.ok) {
          throw Object.assign(new Error('The Session Sync transcript response is too large'), {
            code: 'response_too_large',
          });
        }
        bytes = read.bytes;
      } else {
        bytes = await readBudgetedStream(
          response.body as ReadableStream<Uint8Array>,
          MAX_TRANSCRIPT_RESPONSE_BYTES,
          budget
        );
      }
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    }
    const body: unknown = text === '' ? null : JSON.parse(text);
    if (!response.ok) {
      const rawCode =
        typeof body === 'object' && body !== null && 'error' in body
          ? (body as { error?: { code?: unknown } }).error?.code
          : undefined;
      throw Object.assign(new Error('The Session Sync transcript request failed'), {
        code: typeof rawCode === 'string' ? rawCode : 'http_error',
      });
    }
    return body as T;
  };
}

/** Attachment bytes bounded to the size the entity authorized, never a whole response. */
function transcriptAssetReader(
  fetch: TranscriptFetch,
  budget: TranscriptReadBudget
): NativeAssetReader {
  return async (path, advertisedBytes, init) => {
    budget.reserveBytes(advertisedBytes);
    const response = await fetch(path, init);
    if (!response.body) throw new Error('The Session Sync attachment is missing a body');
    const result = await readBoundedStream(response.body, advertisedBytes);
    if (!result.ok) {
      budget.exceeded();
    }
    budget.releaseBytes(advertisedBytes - result.bytes.byteLength);
    return result.bytes.slice().buffer;
  };
}

/**
 * The committed revision of a hosted session, read from Session Sync's state route. A precreated
 * session with no batches answers 0. `null` means the read failed; a caller must not publish a
 * frozen share without a revision.
 */
export async function readHostedSessionRevision(
  env: HostedShareEnv,
  identity: HostedShareIdentity,
  ctx?: SecretsExecutionContext
): Promise<number | null> {
  if (env.SESSION_SYNC === undefined) return null;
  const token = await transcriptToken(env, identity, ctx);
  if (token === null) return null;
  try {
    const state = await transcriptRequest(transcriptFetch(env.SESSION_SYNC, token))<{
      revision?: unknown;
    }>(`/v1/sessions/${encodeURIComponent(identity.sessionId)}`);
    const revision = state?.revision;
    return typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0
      ? revision
      : null;
  } catch {
    return null;
  }
}

/**
 * A header for a frozen publication whose session entity was committed after it. A post-publish
 * turn or rename advances that single entity, so the filter drops it. The share identity is the
 * authorized source: it never reintroduces the newer entity or its directory.
 */
function publicationSessionHeader(share: {
  sessionId: string;
  title: string | null;
  createdAt: string;
  sharedAtMs: number | null;
}): NativeSnapshotSession {
  const created = Date.parse(share.createdAt);
  const createdMs = Number.isFinite(created) ? created : (share.sharedAtMs ?? 0);
  const updatedMs = share.sharedAtMs === null ? createdMs : Math.max(share.sharedAtMs, createdMs);
  return nativeSnapshotSessionSchema.parse({
    id: share.sessionId,
    ...(share.title === null ? {} : { title: share.title }),
    time: { created: createdMs, updated: updatedMs },
    origin: { directory: '' },
  });
}

/**
 * The public transcript of a hosted session. A frozen share requires its recorded revision: an
 * older token without one fails closed rather than exposing content from after publication.
 */
export async function readHostedShareTranscript(
  env: HostedShareEnv,
  share: HostedShareIdentity & {
    includeNewMessages: boolean;
    syncRevision: number | null;
    /** The publication-time title, for the synthesized header of a frozen share. */
    title: string | null;
    /** The shared row's creation time, an ISO timestamp. */
    createdAt: string;
    /** The signed publication time in epoch milliseconds; null for a live legacy link. */
    sharedAtMs: number | null;
  },
  ctx?: SecretsExecutionContext,
  /** The viewer's request: a disconnect cancels the entity pages and attachment reads. */
  signal?: AbortSignal
): Promise<HostedShareTranscript> {
  const frozen = !share.includeNewMessages;
  if (frozen && share.syncRevision === null) {
    return { kind: 'unavailable', reason: 'revision_missing' };
  }
  if (env.SESSION_SYNC === undefined) {
    return { kind: 'unavailable', reason: 'unconfigured' };
  }
  const token = await transcriptToken(env, share, ctx);
  if (token === null) return { kind: 'unavailable', reason: 'unconfigured' };

  try {
    // Finish inside the credential's lifetime: a read that outlives it fails on a later request.
    const budgetController = new AbortController();
    const budget = new TranscriptReadBudget(() => budgetController.abort());
    const sessionSyncFetch = transcriptFetch(env.SESSION_SYNC, token, budget);
    const deadline = AbortSignal.timeout(TRANSCRIPT_SNAPSHOT_DEADLINE_MS);
    const readSignal =
      signal === undefined
        ? AbortSignal.any([deadline, budgetController.signal])
        : AbortSignal.any([signal, deadline, budgetController.signal]);
    const snapshot = await fetchNativeSnapshot(
      transcriptRequest(sessionSyncFetch, budget),
      share.sessionId,
      readSignal,
      transcriptAssetReader(sessionSyncFetch, budget),
      undefined,
      frozen ? { maxRevision: share.syncRevision ?? undefined } : {}
    );
    if (frozen && snapshot.session === undefined && snapshot.messages.length > 0) {
      snapshot.session = publicationSessionHeader(share);
    }
    let projected;
    try {
      projected = projectNativeSnapshot(snapshot);
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: unknown }).code === 'session_metadata_missing'
      ) {
        // A publication with no session identity and no messages has nothing public to show.
        return {
          kind: 'snapshot',
          body: JSON.stringify({ info: {}, messages: [], sessionDiff: [] }),
        };
      }
      throw error;
    }
    const publicSnapshot = projectPublicSharedSnapshot(
      {
        info: {
          id: projected.session.id,
          ...(projected.session.parentID ? { parentID: projected.session.parentID } : {}),
          ...(projected.session.model ? { model: projected.session.model } : {}),
        },
        messages: projected.messages,
        // A public share never exposes the cumulative whole-session diff.
        sessionDiff: [],
      },
      [projected.session.location, snapshot.session?.origin]
    );
    return {
      kind: 'snapshot',
      body: JSON.stringify(publicSnapshot),
    };
  } catch {
    return { kind: 'unavailable', reason: 'read_failed' };
  }
}

export type SessionSyncExportTranscript =
  | { kind: 'transcript'; body: string }
  | { kind: 'deleted' }
  | { kind: 'missing' }
  | { kind: 'incomplete' }
  | { kind: 'unavailable' };

function transcriptErrorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined;
}

/**
 * Read a session's full current native transcript from Session Sync for a user-data export.
 *
 * Unlike the public share reader this is not frozen to a publication revision and never exposes
 * a cumulative whole-session diff. A missing, deleted, or unreadable Session Sync session is
 * reported distinctly so the caller can decide whether the legacy ingest object is still the
 * right source or the export source must fail instead of recording an empty transcript.
 */
export async function readSessionSyncExportTranscript(
  env: HostedShareEnv,
  identity: HostedShareIdentity,
  ctx?: SecretsExecutionContext,
  signal?: AbortSignal
): Promise<SessionSyncExportTranscript> {
  if (env.SESSION_SYNC === undefined) return { kind: 'unavailable' };
  const token = await transcriptToken(env, identity, ctx);
  if (token === null) return { kind: 'unavailable' };

  try {
    const budgetController = new AbortController();
    const budget = new TranscriptReadBudget(() => budgetController.abort());
    const sessionSyncFetch = transcriptFetch(env.SESSION_SYNC, token, budget);
    const deadline = AbortSignal.timeout(TRANSCRIPT_SNAPSHOT_DEADLINE_MS);
    const readSignal =
      signal === undefined
        ? AbortSignal.any([deadline, budgetController.signal])
        : AbortSignal.any([signal, deadline, budgetController.signal]);
    const snapshot = await fetchNativeSnapshot(
      transcriptRequest(sessionSyncFetch, budget),
      identity.sessionId,
      readSignal,
      transcriptAssetReader(sessionSyncFetch, budget)
    );
    if (snapshot.session === undefined) return { kind: 'missing' };
    let projected;
    try {
      projected = projectNativeSnapshot(snapshot);
    } catch (error) {
      if (transcriptErrorCode(error) === 'session_metadata_missing') {
        return { kind: 'missing' };
      }
      throw error;
    }
    if (projected.incompleteMessageIDs.length > 0) {
      // The projection omits unreconstructed or unresolved messages; never present the
      // remaining transcript as the complete session export.
      return { kind: 'incomplete' };
    }
    return {
      kind: 'transcript',
      body: JSON.stringify({
        info: {
          id: projected.session.id,
          ...(projected.session.parentID ? { parentID: projected.session.parentID } : {}),
          ...(projected.session.model ? { model: projected.session.model } : {}),
        },
        messages: projected.messages,
        sessionDiff: [],
      }),
    };
  } catch (error) {
    const code = transcriptErrorCode(error);
    if (code === 'session_deleted') return { kind: 'deleted' };
    if (code === 'session_not_found' || code === 'not_found') return { kind: 'missing' };
    return { kind: 'unavailable' };
  }
}

/** The effective hosted title from Session Sync's summary index; `null` when unavailable. */
export async function readHostedShareTitle(
  env: HostedShareEnv,
  identity: HostedShareIdentity,
  ctx?: SecretsExecutionContext
): Promise<string | null> {
  const binding = env.SESSION_SYNC;
  if (binding === undefined || !mintsTokens(env.STS)) return null;
  try {
    const read = await readStsToken(
      env.STS,
      {
        audience: STS_SESSION_SYNC_SUMMARIES_READ.audience,
        scope: STS_SESSION_SYNC_SUMMARIES_READ.scope,
      },
      ctx,
      { brokerProof: stsBrokerProof(env) }
    );
    if (read.kind !== 'token') return null;
    const client = createSessionSyncInternalClient({
      origin: SESSION_SYNC_ORIGIN,
      token: read.token,
      fetch: (input, init) => binding.fetch(input, init),
    });
    const summary = await client.lookupSession(identity.userId, {
      version: 1,
      sessionID: identity.sessionId,
    });
    return summary.ok ? (summary.value?.title ?? null) : null;
  } catch {
    return null;
  }
}
