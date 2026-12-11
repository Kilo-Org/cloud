import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  STS_SESSION_SYNC_SUMMARIES_READ,
  STS_SESSION_SYNC_TRANSCRIPT_READ,
} from '@kilocode/sts-contracts';
import {
  encodeSessionTranscriptClaims,
  SESSION_TRANSCRIPT_CLAIMS_HEADER,
  SESSION_TRANSCRIPT_TOKEN_AUDIENCE,
  SESSION_TRANSCRIPT_TOKEN_ISSUER,
  SESSION_TRANSCRIPT_TOKEN_SCHEME,
  SESSION_TRANSCRIPT_TOKEN_TTL_SECONDS,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { createSessionSyncInternalClient } from '@kilocode/worker-utils/session-sync-internal-client';
import type { SessionSummary } from '@kilocode/worker-utils/session-sync-internal-contract';
import { readStsToken, senderAuth, type StsBinding } from '@kilocode/worker-utils/sts-sender';
import {
  fetchNativeSnapshot,
  nativeSnapshotSessionSchema,
  projectNativeSnapshot,
  type NativeAssetReader,
  type NativeSnapshotSession,
} from '@kilocode/cloud-agent-sdk/native-sync-snapshot';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { SignJWT } from 'jose';
import { readSessionIngestSecret, type SessionIngestSecretsEnv } from '../secrets';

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
const MAX_TRANSCRIPT_RESPONSE_BYTES = 8 * 1024 * 1024;
const TRANSCRIPT_SNAPSHOT_DEADLINE_MS = 45_000;

export type HostedShareEnv = SessionIngestSecretsEnv & {
  SESSION_SYNC?: Fetcher;
  WORKER_ENV?: string;
  /**
   * The transcript credential switch (`SenderAuthSchema`, default `legacy`): `legacy` signs the
   * HS256 `SessionTranscript` token with `NEXTAUTH_SECRET`; `sts` mints a
   * `session-sync:transcript.read` service token and carries the same claims in the claims
   * header. An unknown value sends neither credential.
   */
  TRANSCRIPT_AUTH?: string;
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

function sessionSyncEnvironment(env: Pick<HostedShareEnv, 'WORKER_ENV'>): string {
  return env.WORKER_ENV === 'development' ? 'development' : 'production';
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
  const mode = senderAuth(env.TRANSCRIPT_AUTH);
  if (mode === null) return null;
  if (mode === 'sts') {
    if (!mintsTokens(env.STS)) return null;
    const read = await readStsToken(
      env.STS,
      {
        audience: STS_SESSION_SYNC_TRANSCRIPT_READ.audience,
        scope: STS_SESSION_SYNC_TRANSCRIPT_READ.scope,
      },
      ctx
    );
    // A retryable STS outage and a denied mint both leave no credential: the caller answers its
    // existing `unavailable` share result and never falls back to the shared secret.
    if (read.kind !== 'token') return null;
    const now = Math.floor(Date.now() / 1000);
    return {
      kind: 'sts',
      token: read.token,
      claimsHeader: encodeSessionTranscriptClaims({
        sub: identity.userId,
        sessionID: identity.sessionId,
        ...(identity.organizationId ? { organizationID: identity.organizationId } : {}),
        env: sessionSyncEnvironment(env),
        iat: now,
        exp: now + SESSION_TRANSCRIPT_TOKEN_TTL_SECONDS,
      }),
    };
  }
  let secret: string;
  try {
    secret = await readSessionIngestSecret(env, 'NEXTAUTH_SECRET', ctx);
  } catch {
    return null;
  }
  if (!secret) return null;
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({
    sessionID: identity.sessionId,
    ...(identity.organizationId ? { organizationID: identity.organizationId } : {}),
    env: sessionSyncEnvironment(env),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(SESSION_TRANSCRIPT_TOKEN_ISSUER)
    .setAudience(SESSION_TRANSCRIPT_TOKEN_AUDIENCE)
    .setSubject(identity.userId)
    .setIssuedAt(now)
    .setExpirationTime(now + SESSION_TRANSCRIPT_TOKEN_TTL_SECONDS)
    .sign(new TextEncoder().encode(secret));
  return { kind: 'legacy', token };
}

type TranscriptFetch = (path: string, init?: RequestInit) => Promise<Response>;
type TranscriptRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

function transcriptFetch(binding: Fetcher, credential: TranscriptCredential): TranscriptFetch {
  return async (path, init) => {
    if (!SESSION_SYNC_TRANSCRIPT_PATH.test(path.split('?')[0] ?? '')) {
      throw new Error('Unexpected Session Sync transcript path');
    }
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

function transcriptRequest(fetch: TranscriptFetch): TranscriptRequest {
  return async <T>(path: string, init?: RequestInit): Promise<T> => {
    const response = await fetch(path, init);
    let text: string;
    if (response.body === null) {
      text = '';
    } else {
      const read = await readBoundedStream(response.body, MAX_TRANSCRIPT_RESPONSE_BYTES);
      if (!read.ok) {
        throw Object.assign(new Error('The Session Sync transcript response is too large'), {
          code: 'response_too_large',
        });
      }
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(read.bytes);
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
function transcriptAssetReader(fetch: TranscriptFetch): NativeAssetReader {
  return async (path, advertisedBytes, init) => {
    const response = await fetch(path, init);
    if (!response.body) throw new Error('The Session Sync attachment is missing a body');
    const result = await readBoundedStream(response.body, advertisedBytes);
    if (!result.ok) throw new Error('The Session Sync attachment exceeds its advertised size');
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
    const sessionSyncFetch = transcriptFetch(env.SESSION_SYNC, token);
    // Finish inside the credential's lifetime: a read that outlives it fails on a later request.
    const deadline = AbortSignal.timeout(TRANSCRIPT_SNAPSHOT_DEADLINE_MS);
    const readSignal = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
    const snapshot = await fetchNativeSnapshot(
      transcriptRequest(sessionSyncFetch),
      share.sessionId,
      readSignal,
      transcriptAssetReader(sessionSyncFetch),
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
    return {
      kind: 'snapshot',
      body: JSON.stringify({
        info: {
          id: projected.session.id,
          ...(projected.session.parentID ? { parentID: projected.session.parentID } : {}),
          ...(projected.session.model ? { model: projected.session.model } : {}),
        },
        messages: projected.messages,
        // A public share never exposes the cumulative whole-session diff.
        sessionDiff: [],
      }),
    };
  } catch {
    return { kind: 'unavailable', reason: 'read_failed' };
  }
}

/**
 * One hosted session's summary, including its tenant and Cloud Agent binding. A rowless hosted
 * chat (no legacy row) is resolved through this index: the summary is the authority for its
 * tenant and existence. `null` means the session is not a hosted Session Sync session or the
 * index could not answer.
 */
export async function readHostedSessionSummary(
  env: HostedShareEnv,
  identity: { userId: string; sessionId: string },
  ctx?: SecretsExecutionContext
): Promise<SessionSummary | null> {
  const binding = env.SESSION_SYNC;
  if (binding === undefined || !mintsTokens(env.STS)) return null;
  try {
    const read = await readStsToken(
      env.STS,
      {
        audience: STS_SESSION_SYNC_SUMMARIES_READ.audience,
        scope: STS_SESSION_SYNC_SUMMARIES_READ.scope,
      },
      ctx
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
    return summary.ok ? summary.value : null;
  } catch {
    return null;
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
      ctx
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
