import 'server-only';

import { createHash } from 'node:crypto';
import { captureException } from '@sentry/nextjs';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { SESSION_INGEST_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import { SESSION_INGEST_UNAVAILABLE_ERROR_NAME } from '@kilocode/web-shared/lib/trpc/session-messages-page-retryable';
import { sessionIngestCredentialRetryAfterSeconds } from '@kilocode/web-shared/lib/trpc/session-ingest-credential-unavailable';
import {
  resolveServiceSenderAuth,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  ServiceFetchTimeoutError,
  fetchWithinBudget,
  readJsonWithinBudget,
  readTextWithinBudget,
  withinBudget,
} from '@/lib/bounded-service-fetch';
import {
  createWorkerConnectRetryCall,
  isConnectPhaseFailure,
  logWorkerConnectProcedure,
  statusClassOf,
  type WorkerConnectProcedureOutcome,
} from '@kilocode/web-shared/lib/worker-connect-retry';
import {
  toSharedTranscriptMessages,
  type SharedTranscriptMessage,
} from '@/lib/shared-session-transcript';
import { generateBoundedInternalServiceToken } from '@/lib/auth/kilo-token-signing';
import type { SessionIngestUserCredential } from '@/lib/auth/interactive-session-ingest';
import type { ControlPlaneProgress } from '@kilocode/web-shared/lib/trpc/control-plane-budget';
import { SESSION_INGEST_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  readSessionDeleteAttemptKey,
  SESSION_DELETE_ATTEMPT_ID_HEADER,
} from '@kilocode/worker-utils/session-delete-attempt';
import type { User } from '@kilocode/db/schema';
import {
  SESSION_INGEST_PRODUCTION_ORIGIN,
  STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE,
} from '@kilocode/sts-contracts';
import {
  kiloSdkMessageHistorySchema,
  projectPrivateWorktreePaths,
  sessionDiffReadSchema,
  sessionShareOptionsSchema,
  SessionSnapshotSchema,
  WORKSPACE_REQUIRES_ROOT_SESSION,
  WORKSPACE_DELETING,
  WORKSPACE_IDENTITY_CONFLICT,
  SESSION_DELETE_RETRY,
  type SessionShareOptions,
  type KiloSdkMessageHistory,
  type SessionDiffRead,
  type SessionSnapshot,
  type SessionMessage,
} from '@kilocode/session-ingest-contracts';

export type { SessionMessage, SessionSnapshot };

/**
 * The credential of web's service-only calls to Session Ingest. The invalidate
 * route admits only a `STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE` token in every
 * environment, so this sender always resolves `sts`: production mints from
 * production STS for its own origin only, and a local development run from the
 * loopback STS to the loopback Worker.
 */
const sessionIngestSender = resolveServiceSenderAuth({
  auth: 'sts',
  url: SESSION_INGEST_WORKER_URL,
  productionOrigin: SESSION_INGEST_PRODUCTION_ORIGIN,
  runtime: process.env,
});
const sessionIngestInvalidateBaseUrl =
  sessionIngestSender.kind === 'sts' && sessionIngestSender.environment === 'production'
    ? SESSION_INGEST_PRODUCTION_ORIGIN
    : SESSION_INGEST_WORKER_URL;

/**
 * Redact a request URL to an allow-listed route label for logging: the
 * pathname with its dynamic segment (session id or share token) replaced by a
 * placeholder, and never the query string.
 *
 * The route marker is matched anywhere in the pathname, not anchored to its
 * start: every call site concatenates `SESSION_INGEST_WORKER_URL` as-is
 * (`config.server.ts:479` returns the env value unchanged), so a configured
 * trailing slash or path prefix yields `//api/session/<id>/...` or
 * `/prefix/api/session/<id>/...`. Anchoring here would let the dynamic segment
 * through unredacted. The label is rebuilt from the matched route, so the
 * configured base — including any path prefix — never reaches the log. Anything
 * that is not an allow-listed route shape falls back to a constant, so an
 * unrecognised path can never emit a session id or share token.
 */
function redactedRouteForLog(requestUrl: string): string {
  try {
    const pathname = new URL(requestUrl).pathname;
    const sessionRoute = pathname.match(/\/api\/session\/[^/]+/);
    if (sessionRoute) {
      return `/api/session/:sessionId${pathname.slice(
        (sessionRoute.index ?? 0) + sessionRoute[0].length
      )}`;
    }
    const shareRoute = pathname.match(/\/session\/[^/]+/);
    if (shareRoute) {
      return `/session/:shareToken${pathname.slice(
        (shareRoute.index ?? 0) + shareRoute[0].length
      )}`;
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Bound one session-ingest worker fetch with the shared control-plane upstream
 * budget.
 *
 * A worker that never answers rejects with `ServiceFetchTimeoutError` inside
 * `CONTROL_PLANE_UPSTREAM_BUDGET_MS` (strictly under the mobile app's 15s
 * `CONTROL_PLANE_DEADLINE_MS`) instead of holding the calling control-plane
 * procedure open until the client deadline fires or the gateway answers 504.
 * Call sites propagate the timeout to their router, and
 * `sessionIngestTrpcError` maps it to `SERVICE_UNAVAILABLE`: a stalled
 * upstream is retryable on the client, never reported as a defect here. Other
 * transport failures keep `INTERNAL_SERVER_ERROR`.
 *
 * On a budget expiry exactly one allow-listed line is emitted. It carries the
 * redacted route, the elapsed time and a fixed outcome — never the
 * Authorization header, the internal-service token, the session id, the share
 * token or a query string.
 */
async function fetchSessionIngest(
  requestUrl: string,
  init: RequestInit = {},
  budgetMs?: number
): Promise<Response> {
  const startedAt = Date.now();
  try {
    return await fetchWithinBudget(requestUrl, init, budgetMs === undefined ? {} : { budgetMs });
  } catch (error) {
    if (error instanceof ServiceFetchTimeoutError) {
      const durationMs = Date.now() - startedAt;
      const deleteAttemptKey = await readSessionDeleteAttemptKey(new Headers(init.headers));
      console.log(
        JSON.stringify({
          type: 'session_ingest_timeout',
          route: redactedRouteForLog(requestUrl),
          stage: error.stage,
          budget: 'control_plane_upstream',
          durationMs,
          outcome: 'timeout',
          ...(deleteAttemptKey === undefined ? {} : { deleteAttemptKey }),
        })
      );
    }
    throw error;
  }
}

/**
 * A UTS-minted Session Ingest bearer the worker refused with 401. The browser
 * session's credential is no longer accepted, so the caller must not retry the
 * read with the legacy service assertion.
 */
export class SessionIngestAuthDeniedError extends Error {
  constructor() {
    super('Session Ingest refused the browser-session credential');
    this.name = 'SessionIngestAuthDeniedError';
  }
}

/**
 * A UTS Session Ingest worker that answered 503: retryable unavailability,
 * carrying the worker's `Retry-After` in whole seconds when it named one.
 */
export class SessionIngestUnavailableError extends Error {
  constructor(readonly retryAfterSeconds: number | null) {
    super('Session Ingest is temporarily unavailable');
    this.name = SESSION_INGEST_UNAVAILABLE_ERROR_NAME;
  }
}

/** Whole seconds of a `Retry-After` header, or null when it names none. */
function retryAfterSecondsOf(response: Response): number | null {
  const value = response.headers.get('Retry-After');
  if (value === null) return null;
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds >= 0 ? seconds : null;
}

type SessionIngestFailureEndpoint =
  | 'export'
  | 'diff'
  | 'messagesPage'
  | 'share'
  | 'unshare'
  | 'delete';

/**
 * The endpoints whose 503 is the worker's documented retryable answer, not
 * an unexpected one. The transcript page read is the one endpoint a cold UTS
 * key set refuses this way: the worker names a retry window, the router answers
 * with it unchanged and counts the occurrence, and the server `beforeSend`
 * keeps the answer out of the error tracker. Share publication also answers a
 * fixed 503 when its own database cannot serve the request, and so does share
 * revocation. Every other endpoint keeps reporting its 503.
 */
const SANITIZED_UNAVAILABLE_ENDPOINTS: ReadonlySet<SessionIngestFailureEndpoint> = new Set([
  'messagesPage',
  'share',
  'unshare',
]);

/**
 * The error one refused Session Ingest answer becomes.
 *
 * The selected UTS arm keeps the worker's meaning: 401 is a typed auth denial
 * and 503 is retryable unavailability with the worker's `Retry-After`. Its body
 * is never read, so no worker text reaches a client, an error message or
 * Sentry. The legacy arm keeps today's error text, which includes the body.
 * A retryable unavailability on an endpoint that expects it is returned without
 * a capture here on either arm; the router that owns the procedure records the
 * occurrence. No session identifier is attached to it.
 */
async function sessionIngestFailure(
  response: Response,
  endpoint: SessionIngestFailureEndpoint,
  label: string,
  sessionId: string,
  uts: boolean,
  readLegacyErrorText = () => response.text()
): Promise<Error> {
  if (response.status === 503 && SANITIZED_UNAVAILABLE_ENDPOINTS.has(endpoint)) {
    void response.body?.cancel().catch(() => undefined);
    return new SessionIngestUnavailableError(retryAfterSecondsOf(response));
  }
  if (uts) {
    void response.body?.cancel().catch(() => undefined);
    const error =
      response.status === 401
        ? new SessionIngestAuthDeniedError()
        : response.status === 503
          ? new SessionIngestUnavailableError(retryAfterSecondsOf(response))
          : new Error(`${label} failed: ${response.status} ${response.statusText}`);
    captureException(error, {
      tags: { source: 'session-ingest-client', endpoint },
      extra: { sessionId, status: response.status },
    });
    return error;
  }

  const errorText = await readLegacyErrorText().catch((error: unknown) => {
    if (error instanceof ServiceFetchTimeoutError) throw error;
    return '';
  });
  const error = new Error(
    `${label} failed: ${response.status} ${response.statusText}${errorText ? ` - ${errorText}` : ''}`
  );
  captureException(error, {
    tags: { source: 'session-ingest-client', endpoint },
    extra: { sessionId, status: response.status },
  });
  return error;
}

/**
 * The tRPC error one session-ingest call failure becomes.
 *
 * A budget expiry or a worker's 503 is an upstream that is not answering now,
 * not a fault in this control plane, so it stays retryable:
 * `SERVICE_UNAVAILABLE`. A 401 on the UTS arm is a typed auth denial:
 * `UNAUTHORIZED`. Every other failure keeps the `INTERNAL_SERVER_ERROR`
 * contract the routers already publish for an unexpected worker answer.
 * `cause` is preserved so the original failure stays attributable in logs,
 * Sentry and the route adapter's `Retry-After`.
 */
export function sessionIngestTrpcError(message: string, cause: unknown): TRPCError {
  return new TRPCError({
    code:
      cause instanceof SessionIngestAuthDeniedError
        ? 'UNAUTHORIZED'
        : cause instanceof ServiceFetchTimeoutError ||
            cause instanceof SessionIngestUnavailableError
          ? 'SERVICE_UNAVAILABLE'
          : 'INTERNAL_SERVER_ERROR',
    message,
    cause,
  });
}

/**
 * The `Retry-After` a session-ingest procedure failure asks for, for the route
 * adapter's `responseMeta`; empty otherwise. A worker's own 503 names its retry
 * window, and so does the typed interactive-credential answer.
 */
export function sessionIngestResponseHeaders(errors: readonly TRPCError[]): Record<string, string> {
  for (const error of errors) {
    const retryAfterSeconds =
      error.cause instanceof SessionIngestUnavailableError
        ? error.cause.retryAfterSeconds
        : sessionIngestCredentialRetryAfterSeconds(error);
    if (retryAfterSeconds !== null) {
      return { 'Retry-After': String(retryAfterSeconds) };
    }
  }
  return {};
}

async function sessionIngestUserBearer(credential: SessionIngestUserCredential) {
  if (typeof credential !== 'string') {
    return { token: credential.token, redirect: 'error' as const };
  }
  const token = await generateBoundedInternalServiceToken(credential, {
    audience: SESSION_INGEST_AUDIENCE,
    expiresIn: 60 * 60,
  });
  return { token };
}

/**
 * Fetch the session snapshot from the session-ingest service.
 *
 * A user ID selects the existing internal service assertion; an authenticated Web
 * request can supply the Session Ingest bearer already minted for its browser session.
 *
 * @returns The full snapshot (info + messages), or null if the session was not found.
 */
export async function fetchSessionSnapshot(
  sessionId: string,
  credential: SessionIngestUserCredential
): Promise<SessionSnapshot | null> {
  if (!SESSION_INGEST_WORKER_URL) {
    throw new Error('SESSION_INGEST_WORKER_URL is not configured');
  }

  const { token, ...transport } = await sessionIngestUserBearer(credential);
  const url = `${SESSION_INGEST_WORKER_URL}/api/session/${encodeURIComponent(sessionId)}/export`;

  const response = await fetchSessionIngest(url, {
    headers: { Authorization: `Bearer ${token}` },
    ...transport,
  });

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    throw await sessionIngestFailure(
      response,
      'export',
      'Session ingest export',
      sessionId,
      typeof credential !== 'string'
    );
  }

  return SessionSnapshotSchema.parse(await response.json());
}

/**
 * Convenience wrapper: fetch only the messages array for a session.
 * Accepts a full User object for compatibility with tRPC endpoint callers.
 */
export async function fetchSessionMessages(
  sessionId: string,
  user: User
): Promise<SessionMessage[] | null> {
  const snapshot = await fetchSessionSnapshot(sessionId, user.id);
  return snapshot?.messages ?? null;
}

const SessionMessagesPageResponseSchema = z.object({
  success: z.literal(true),
  kiloSessionId: z.string().min(1),
  history: kiloSdkMessageHistorySchema.nullable(),
  // Session-level metadata (records keyed by `kilo.<feature>`, e.g.
  // `kilo.goal`). Optional so an older worker response stays parseable.
  sessionMetadata: z.record(z.string(), z.unknown()).nullable().optional(),
});

export type SessionMessagesPageOptions = {
  /** Bounded by the worker's shared maximum (100). Mobile default is 50. */
  limit?: number;
  /** Opaque cursor returned by a previous page; requires a positive limit. */
  before?: string;
  /** Server-only progress for the caller's existing outer deadline. */
  progress?: ControlPlaneProgress;
  /**
   * What is left of the caller's single upstream deadline. A cold credential
   * mint spends part of it, so the fetch must not start a fresh budget of its
   * own. Omitted means the full {@link CONTROL_PLANE_UPSTREAM_BUDGET_MS}.
   */
  budgetMs?: number;
  /**
   * The caller's cancellation signal. It bounds the fetch and the response
   * body read, so a client that gave up is not kept transferring a transcript.
   */
  signal?: AbortSignal;
};

export type SessionMessagesPageResult = {
  kiloSessionId: string;
  history: KiloSdkMessageHistory | null;
  /** Session-level metadata from the ingest snapshot, when available. */
  sessionMetadata?: Record<string, unknown> | null;
  watermarkEventId?: number | null;
};

/**
 * Fetch a bounded page of persisted SDK messages for any Kilo session the
 * user owns. Mirrors the access-checked RPC the worker exposes via service
 * binding; returns `null` for sessions the user cannot read so the tRPC
 * router can surface a stable `NOT_FOUND`. Typed failure outcomes
 * (`retryable_failure`, `too_large`, `invalid_data`) are passed through
 * verbatim so the caller can distinguish retryable from non-retryable
 * failures without inferring retry semantics client-side.
 */
export async function fetchSessionMessagesPage(
  sessionId: string,
  credential: SessionIngestUserCredential,
  options: SessionMessagesPageOptions
): Promise<SessionMessagesPageResult | null> {
  if (!SESSION_INGEST_WORKER_URL) {
    throw new Error('SESSION_INGEST_WORKER_URL is not configured');
  }

  const params = new URLSearchParams();
  if (options.limit !== undefined) {
    params.set('limit', String(options.limit));
  }
  if (options.before !== undefined) {
    params.set('before', options.before);
  }

  const query = params.toString();
  const url = `${SESSION_INGEST_WORKER_URL}/api/session/${encodeURIComponent(sessionId)}/messages${
    query ? `?${query}` : ''
  }`;

  const { progress } = options;
  const signal = options.signal;
  const budgetMs = options.budgetMs ?? CONTROL_PLANE_UPSTREAM_BUDGET_MS;
  const deadlineAt = Date.now() + budgetMs;
  const { token, ...transport } = await withinBudget(
    sessionIngestUserBearer(credential),
    deadlineAt - Date.now(),
    'credential'
  );
  // A transcript page is an idempotent read: one replay after a connect that
  // delivered nothing recovers a transient stall inside the same
  // messages-page budget. The handle records whether a replay was dispatched,
  // so a procedure outcome is logged only for a retried call.
  const retry = createWorkerConnectRetryCall({
    destination: 'session-ingest',
    procedure: 'session_messages_page',
  });
  let retryOutcomeLogged = false;
  const logRetryOutcome = (outcome: WorkerConnectProcedureOutcome): void => {
    if (retryOutcomeLogged || !retry.dispatched) return;
    retryOutcomeLogged = true;
    logWorkerConnectProcedure({
      destination: retry.destination,
      procedure: retry.procedure,
      ...outcome,
    });
  };

  try {
    if (progress) progress.pendingPhase = 'session_ingest_history_headers';
    let response: Response;
    try {
      response = await fetchWithinBudget(
        url,
        {
          headers: { Authorization: `Bearer ${token}` },
          ...transport,
          signal,
        },
        {
          budgetMs: deadlineAt - Date.now(),
          connectRetry: retry,
        }
      );
    } catch (error) {
      // A connection that delivered nothing means the worker was unreachable
      // for this budget, whether or not a replay fit. Answer it with the typed
      // fetch timeout the route already maps to the retryable
      // SERVICE_UNAVAILABLE (503), not a raw transport error it would report as
      // an internal failure.
      if (isConnectPhaseFailure(error) && signal?.aborted !== true) {
        logRetryOutcome({ outcome: 'error', errorKind: 'transport' });
        throw new ServiceFetchTimeoutError(
          Math.max(0, deadlineAt - Date.now()),
          budgetMs,
          'fetch_headers'
        );
      }
      throw error;
    }

    if (response.status === 404) {
      // The resolver turns this null into NOT_FOUND; the read did not complete,
      // so the replay's terminal outcome is an error, not a completion.
      logRetryOutcome({
        outcome: 'error',
        errorKind: 'transport',
        statusClass: statusClassOf(response.status),
      });
      return null;
    }

    if (progress) progress.pendingPhase = 'session_ingest_history_body';
    if (!response.ok) {
      logRetryOutcome({
        outcome: 'error',
        errorKind: 'transport',
        statusClass: statusClassOf(response.status),
      });
      throw await sessionIngestFailure(
        response,
        'messagesPage',
        'Session ingest messages page',
        sessionId,
        typeof credential !== 'string',
        () => readTextWithinBudget(response, deadlineAt - Date.now(), budgetMs, undefined, signal)
      );
    }

    const parsed = SessionMessagesPageResponseSchema.safeParse(
      await readJsonWithinBudget(response, deadlineAt - Date.now(), budgetMs, signal)
    );
    if (!parsed.success) {
      const error = new Error(
        `Session ingest messages page returned an unexpected response: ${parsed.error.message}`
      );
      captureException(error, {
        tags: { source: 'session-ingest-client', endpoint: 'messagesPage' },
        extra: { sessionId, issues: parsed.error.issues },
      });
      throw error;
    }

    const history = parsed.data.history;
    if (history !== null && 'kind' in history) {
      // The worker answered 200 with a typed history failure; the caller still
      // receives that outcome verbatim, but the replay did not complete.
      logRetryOutcome({
        outcome: 'error',
        errorKind: 'history',
        failureKind: history.kind,
      });
    } else {
      logRetryOutcome({ outcome: 'completed' });
    }
    return {
      kiloSessionId: parsed.data.kiloSessionId,
      history,
      ...(parsed.data.sessionMetadata === undefined
        ? {}
        : { sessionMetadata: parsed.data.sessionMetadata }),
    };
  } catch (error) {
    if (error instanceof ServiceFetchTimeoutError) {
      logRetryOutcome({ outcome: 'expiry' });
    } else if (signal?.aborted === true) {
      logRetryOutcome({ outcome: 'cancellation' });
    } else {
      logRetryOutcome({ outcome: 'error', errorKind: 'transport' });
    }
    throw error;
  }
}

const SessionDiffResponseSchema = z.object({
  success: z.literal(true),
  diff: sessionDiffReadSchema,
});

const SessionDiffMissingResponseSchema = z.object({
  success: z.literal(false),
  error: z.literal('session_diff_missing'),
});

export type FetchedSessionDiff = SessionDiffRead | { kind: 'missing' };

/**
 * Fetch the stored cumulative diff for a Kilo session the user can read.
 * Returns `null` for sessions the user cannot read and `{ kind: 'missing' }`
 * when the stored diff object is permanently gone. The credential is the same
 * as for `fetchSessionSnapshot`.
 */
export async function fetchSessionDiff(
  sessionId: string,
  credential: SessionIngestUserCredential
): Promise<FetchedSessionDiff | null> {
  if (!SESSION_INGEST_WORKER_URL) {
    throw new Error('SESSION_INGEST_WORKER_URL is not configured');
  }

  const { token, ...transport } = await sessionIngestUserBearer(credential);
  const startedAt = Date.now();
  const url = `${SESSION_INGEST_WORKER_URL}/api/session/${encodeURIComponent(sessionId)}/diff`;
  const response = await fetchSessionIngest(url, {
    headers: { Authorization: `Bearer ${token}` },
    ...transport,
  });

  if (response.status === 404) {
    const body = await readJsonWithinBudget(
      response,
      Math.max(0, CONTROL_PLANE_UPSTREAM_BUDGET_MS - (Date.now() - startedAt)),
      CONTROL_PLANE_UPSTREAM_BUDGET_MS
    ).catch((error: unknown) => {
      if (error instanceof ServiceFetchTimeoutError) throw error;
      return undefined;
    });
    if (SessionDiffMissingResponseSchema.safeParse(body).success) {
      return { kind: 'missing' };
    }
    return null;
  }

  if (!response.ok) {
    throw await sessionIngestFailure(
      response,
      'diff',
      'Session ingest diff',
      sessionId,
      typeof credential !== 'string'
    );
  }

  const parsed = SessionDiffResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    const error = new Error(
      `Session ingest diff returned an unexpected response: ${parsed.error.message}`
    );
    captureException(error, {
      tags: { source: 'session-ingest-client', endpoint: 'diff' },
      extra: { sessionId, issues: parsed.error.issues },
    });
    throw error;
  }
  return parsed.data.diff;
}

const ShareResponseSchema = z
  .object({
    success: z.literal(true),
    share_token: z.string().min(1),
    /* The capability the worker wrote. Optional because a worker older than this
       client answers with the token alone; the caller then keeps today's
       behaviour, which is showing the link without rotation detection. */
    public_id: z.string().min(1).optional(),
  })
  .strict();

const SharedSessionMetadataResponseSchema = z
  .object({
    success: z.literal(true),
    title: z.string().nullable(),
    owner_name: z.string().nullable(),
    git_url: z.string().nullable().optional(),
    git_branch: z.string().nullable().optional(),
    created_at: z.string().nullable().optional(),
  })
  .strict();

const SharedSessionWithMetadataResponseSchema = z
  .object({
    metadata: SharedSessionMetadataResponseSchema,
    snapshot: SessionSnapshotSchema,
  })
  .strict();

const SharedSessionTranscriptUnavailableResponseSchema = z
  .object({
    success: z.literal(false),
    error: z.literal('transcript_unavailable'),
    reason: z.string(),
    metadata: SharedSessionMetadataResponseSchema,
  })
  .strict();

const LegacySharedSessionTranscriptUnavailableResponseSchema = z
  .object({
    success: z.literal(false),
    error: z.literal('transcript_unavailable'),
    reason: z.string(),
  })
  .strict();

function toSharedSessionMetadata(
  metadata: z.infer<typeof SharedSessionMetadataResponseSchema>
): SharedSessionMetadata {
  return {
    title: metadata.title,
    ownerName: metadata.owner_name,
    gitUrl: metadata.git_url ?? null,
    gitBranch: metadata.git_branch ?? null,
    createdAt: metadata.created_at ?? null,
  };
}

export class SessionShareTooLargeError extends Error {
  constructor() {
    super('Session details are too large to share. Existing links are unchanged.');
    this.name = 'SessionShareTooLargeError';
  }
}

/**
 * Share a session via the session-ingest worker.
 *
 * Calls POST /session/:sessionId/share, which rotates the public capability.
 * Each call issues a fresh share generation and invalidates the previous link.
 *
 * @returns The opaque JWT used to construct the /s/{share_token} share URL, and
 *   the capability the worker created, which is what tells this link from a
 *   later one. `public_id` is null only while a worker older than this client
 *   answers.
 */
export async function shareSession(
  sessionId: string,
  credential: SessionIngestUserCredential,
  options: Partial<SessionShareOptions> = {}
): Promise<{ share_token: string; public_id: string | null }> {
  if (!SESSION_INGEST_WORKER_URL) {
    throw new Error('SESSION_INGEST_WORKER_URL is not configured');
  }

  const { token, ...transport } = await sessionIngestUserBearer(credential);
  const url = `${SESSION_INGEST_WORKER_URL}/api/session/${encodeURIComponent(sessionId)}/share`;

  const response = await fetchSessionIngest(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(sessionShareOptionsSchema.parse(options)),
    ...transport,
  });

  if (response.status === 413) {
    throw new SessionShareTooLargeError();
  }

  if (response.status === 404) {
    throw new Error('Session not found');
  }

  if (!response.ok) {
    throw await sessionIngestFailure(
      response,
      'share',
      'Session ingest share',
      sessionId,
      typeof credential !== 'string'
    );
  }

  // The worker has already rotated the capability once it answers 2xx, so the
  // local cache is stale even if the response body cannot be parsed.
  invalidateSharedSessionCache();
  const body = ShareResponseSchema.parse(await response.json());
  return { share_token: body.share_token, public_id: body.public_id ?? null };
}

/**
 * Revoke a session's public share link via the session-ingest worker.
 *
 * Calls POST /session/:sessionId/unshare which clears `public_id`.
 * Owner-only on the worker; a missing or inaccessible session is 404.
 */
export async function unshareSession(
  sessionId: string,
  credential: SessionIngestUserCredential
): Promise<void> {
  if (!SESSION_INGEST_WORKER_URL) {
    throw new Error('SESSION_INGEST_WORKER_URL is not configured');
  }

  const { token, ...transport } = await sessionIngestUserBearer(credential);
  const url = `${SESSION_INGEST_WORKER_URL}/api/session/${encodeURIComponent(sessionId)}/unshare`;

  const response = await fetchSessionIngest(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    ...transport,
  });

  if (response.status === 404) {
    // A missing session can be a deletion racing this request; do not keep
    // serving a cached transcript for a capability that no longer resolves.
    invalidateSharedSessionCache();
    throw new Error('Session not found');
  }

  if (!response.ok) {
    throw await sessionIngestFailure(
      response,
      'unshare',
      'Session ingest unshare',
      sessionId,
      typeof credential !== 'string'
    );
  }
  invalidateSharedSessionCache();
}

export type SharedSessionMetadata = {
  title: string | null;
  ownerName: string | null;
  gitUrl: string | null;
  gitBranch: string | null;
  createdAt: string | null;
};

/**
 * Resolve the metadata for a public session share token without downloading
 * the session snapshot. The token is intentionally never included in errors
 * or Sentry context.
 */
export async function fetchSharedSessionMetadata(
  shareToken: string,
  budgetMs?: number
): Promise<SharedSessionMetadata | null> {
  if (!SESSION_INGEST_WORKER_URL) {
    throw new Error('SESSION_INGEST_WORKER_URL is not configured');
  }

  const url = `${SESSION_INGEST_WORKER_URL}/session/${encodeURIComponent(shareToken)}/metadata`;
  // The metadata body shares the same upstream budget as the request: a
  // stalled body must not hold cache revalidation past the caller's deadline.
  const startedAt = Date.now();
  const totalBudgetMs = budgetMs ?? CONTROL_PLANE_UPSTREAM_BUDGET_MS;
  const response = await fetchSessionIngest(url, { cache: 'no-store' }, totalBudgetMs);

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    const error = new Error(
      `Session ingest metadata failed: ${response.status} ${response.statusText}`
    );
    captureException(error, {
      tags: { source: 'session-ingest-client', endpoint: 'metadata' },
      extra: { status: response.status },
    });
    throw error;
  }

  let body: unknown;
  try {
    body = await readJsonWithinBudget(
      response,
      Math.max(0, totalBudgetMs - (Date.now() - startedAt)),
      totalBudgetMs
    );
  } catch (error) {
    if (error instanceof ServiceFetchTimeoutError) throw error;
    body = undefined;
  }
  const parsed = SharedSessionMetadataResponseSchema.safeParse(body);
  if (!parsed.success) {
    const error = new Error('Session ingest metadata response was malformed');
    captureException(error, {
      tags: { source: 'session-ingest-client', endpoint: 'metadata' },
      extra: { status: response.status, issues: parsed.error.issues },
    });
    throw error;
  }

  return toSharedSessionMetadata(parsed.data);
}

/**
 * Fetch the public session snapshot for a share token. The token is
 * intentionally never included in errors or Sentry context.
 */
export async function fetchSharedSessionSnapshot(
  shareToken: string
): Promise<SessionSnapshot | null> {
  if (!SESSION_INGEST_WORKER_URL) {
    throw new Error('SESSION_INGEST_WORKER_URL is not configured');
  }

  const url = `${SESSION_INGEST_WORKER_URL}/session/${encodeURIComponent(shareToken)}`;
  const response = await fetchSessionIngest(url, { cache: 'no-store' });

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    const error = new Error(
      `Session ingest snapshot failed: ${response.status} ${response.statusText}`
    );
    captureException(error, {
      tags: { source: 'session-ingest-client', endpoint: 'shared-snapshot' },
      extra: { status: response.status },
    });
    throw error;
  }

  const parsed = SessionSnapshotSchema.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) {
    const error = new Error('Session ingest snapshot response was malformed');
    captureException(error, {
      tags: { source: 'session-ingest-client', endpoint: 'shared-snapshot' },
      extra: { status: response.status, issues: parsed.error.issues },
    });
    throw error;
  }

  return toPublicSharedSnapshot(parsed.data);
}

/**
 * A share is public, so the private directory of a Cloud Agent worktree is replaced
 * with a fixed one everywhere the transcript names it.
 */
function toPublicSharedSnapshot(snapshot: SessionSnapshot): SessionSnapshot {
  return projectPrivateWorktreePaths(
    snapshot,
    [snapshot.info, ...snapshot.messages.map(message => message.info)],
    '/cloud-agent/workspace'
  );
}

export type SharedSessionWithMetadata = {
  metadata: SharedSessionMetadata;
  snapshot: SessionSnapshot | null;
  transcriptUnavailable: boolean;
};

/**
 * Resolve a share's identity without its transcript when a transcript read
 * failed, so the viewer still renders the session with the transcript marked
 * unavailable. `budgetMs` is what is left of the caller's one upstream budget.
 */
async function resolveSharedSessionMetadataFallback(
  shareToken: string,
  budgetMs: number
): Promise<SharedSessionWithMetadata | null> {
  const metadata = await fetchSharedSessionMetadata(shareToken, budgetMs);
  if (!metadata) return null;
  return { metadata, snapshot: null, transcriptUnavailable: true };
}

/**
 * Read a public share's metadata and snapshot in one worker request.
 *
 * Returns null when the token names no live share. A valid share whose
 * transcript cannot be read still resolves with its metadata and
 * `transcriptUnavailable: true`. Older workers ignore `include_metadata=1`
 * and answer with the raw snapshot, so the metadata is then read separately.
 * `budgetMs` defaults to the full upstream budget; a caller sharing one budget
 * across earlier work passes what is left so the whole call stays bounded by
 * that single budget. The token is intentionally never included in errors or
 * Sentry context.
 */
export async function fetchSharedSessionWithMetadata(
  shareToken: string,
  budgetMs: number = CONTROL_PLANE_UPSTREAM_BUDGET_MS
): Promise<SharedSessionWithMetadata | null> {
  if (!SESSION_INGEST_WORKER_URL) {
    throw new Error('SESSION_INGEST_WORKER_URL is not configured');
  }

  // One upstream budget covers the combined read and any fallback /metadata
  // read it needs, so a rolling-deploy fallback never spends two full budgets
  // and trips the control-plane procedure deadline.
  const startedAt = Date.now();
  const remainingBudgetMs = (): number => Math.max(0, budgetMs - (Date.now() - startedAt));
  const url = `${SESSION_INGEST_WORKER_URL}/session/${encodeURIComponent(shareToken)}?include_metadata=1`;
  const response = await fetchSessionIngest(url, { cache: 'no-store' }, remainingBudgetMs());

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    if (response.status === 503) {
      let body: unknown;
      try {
        body = await readJsonWithinBudget(response, remainingBudgetMs(), budgetMs);
      } catch (error) {
        if (error instanceof ServiceFetchTimeoutError) throw error;
        body = undefined;
      }
      const unavailable = SharedSessionTranscriptUnavailableResponseSchema.safeParse(body);
      if (unavailable.success) {
        return {
          metadata: toSharedSessionMetadata(unavailable.data.metadata),
          snapshot: null,
          transcriptUnavailable: true,
        };
      }
      const legacyUnavailable =
        LegacySharedSessionTranscriptUnavailableResponseSchema.safeParse(body);
      if (legacyUnavailable.success) {
        // An older worker answers 503 for a transcript read failure without
        // metadata; fall back to resolving the share's identity separately so
        // the viewer can still render it. Other 503s (such as a failed share
        // lookup) report without a second request.
        return await resolveSharedSessionMetadataFallback(shareToken, remainingBudgetMs());
      }
    }
    const error = new Error(
      `Session ingest shared session failed: ${response.status} ${response.statusText}`
    );
    captureException(error, {
      tags: { source: 'session-ingest-client', endpoint: 'shared-session' },
      extra: { status: response.status },
    });
    throw error;
  }

  let body: unknown;
  try {
    body = await readJsonWithinBudget(response, remainingBudgetMs(), budgetMs);
  } catch (error) {
    // A stalled body must not hold the shared-session read past the one
    // upstream budget, so the timeout propagates as the retryable upstream
    // failure instead of falling back to a second request.
    if (error instanceof ServiceFetchTimeoutError) throw error;
    // On the pre-cutover DO path the worker sends 200 as soon as the transcript
    // stream exists, so a mid-stream read failure rejects the body after the
    // headers. Resolve the share's identity separately so a valid capability
    // still renders with the transcript marked unavailable.
    return await resolveSharedSessionMetadataFallback(shareToken, remainingBudgetMs());
  }
  if (
    typeof body === 'object' &&
    body !== null &&
    Object.prototype.hasOwnProperty.call(body, 'metadata')
  ) {
    const parsed = SharedSessionWithMetadataResponseSchema.safeParse(body);
    if (!parsed.success) {
      const error = new Error('Session ingest shared session response was malformed');
      captureException(error, {
        tags: { source: 'session-ingest-client', endpoint: 'shared-session' },
        extra: { status: response.status, issues: parsed.error.issues },
      });
      throw error;
    }
    return {
      metadata: toSharedSessionMetadata(parsed.data.metadata),
      snapshot: toPublicSharedSnapshot(parsed.data.snapshot),
      transcriptUnavailable: false,
    };
  }

  // Rolling-deploy fallback: an older worker ignored `include_metadata=1` and
  // returned the raw snapshot.
  const parsedSnapshot = SessionSnapshotSchema.safeParse(body);
  if (!parsedSnapshot.success) {
    const error = new Error('Session ingest snapshot response was malformed');
    captureException(error, {
      tags: { source: 'session-ingest-client', endpoint: 'shared-snapshot' },
      extra: { status: response.status, issues: parsedSnapshot.error.issues },
    });
    throw error;
  }
  const metadata = await fetchSharedSessionMetadata(shareToken, remainingBudgetMs());
  if (!metadata) return null;
  return {
    metadata,
    snapshot: toPublicSharedSnapshot(parsedSnapshot.data),
    transcriptUnavailable: false,
  };
}

/** A public share as the read-only viewer needs it: who shared it, and what it says. */
export type SharedSessionRead = {
  metadata: SharedSessionMetadata;
  messages: SharedTranscriptMessage[];
  /**
   * The link is valid but the snapshot behind it could not be read. The viewer
   * still shows the session's identity and says the transcript is unavailable,
   * exactly like the public web page does.
   */
  transcriptUnavailable: boolean;
  /**
   * The exclusive end index of the next older page, or null when the current
   * page reaches the oldest message.
   */
  nextCursor: number | null;
  hasMore: boolean;
};

export type SharedSessionPageOptions = {
  cursor?: number;
  limit?: number;
};

const SHARED_SESSION_DEFAULT_PAGE_LIMIT = 50;
const SHARED_SESSION_MAX_PAGE_LIMIT = 100;
const SHARED_SESSION_CACHE_MAX_ENTRIES = 64;
const SHARED_SESSION_CACHE_MAX_ENTRY_BYTES = 1_000_000;
const SHARED_SESSION_CACHE_MAX_TOTAL_BYTES = 8_000_000;
const SHARED_SESSION_CACHE_TTL_MS = 60_000;

type SharedSessionCacheEntry = {
  metadata: SharedSessionMetadata;
  messages: SharedTranscriptMessage[];
  expiresAt: number;
  sizeBytes: number;
};

/** A load started before an invalidation must not repopulate the cache. */
type SharedSessionLoadFence = {
  key: string;
  invalidated: boolean;
};

const sharedSessionCache = new Map<string, SharedSessionCacheEntry>();
const sharedSessionLoads = new Set<SharedSessionLoadFence>();
let sharedSessionCacheTotalBytes = 0;

function sharedSessionCacheKey(shareToken: string): string {
  return createHash('sha256').update(shareToken).digest('hex');
}

function estimateSharedSessionCacheSizeBytes(
  metadata: SharedSessionMetadata,
  messages: readonly SharedTranscriptMessage[]
): number {
  try {
    return JSON.stringify({ metadata, messages })?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function deleteSharedSessionCacheEntry(key: string): void {
  const entry = sharedSessionCache.get(key);
  if (!entry) {
    return;
  }
  sharedSessionCacheTotalBytes -= entry.sizeBytes;
  sharedSessionCache.delete(key);
}

function pruneExpiredSharedSessionCache(now: number): void {
  for (const [key, entry] of sharedSessionCache) {
    if (entry.expiresAt <= now) {
      deleteSharedSessionCacheEntry(key);
    }
  }
}

function readSharedSessionCache(shareToken: string): SharedSessionCacheEntry | null {
  pruneExpiredSharedSessionCache(Date.now());
  const key = sharedSessionCacheKey(shareToken);
  const entry = sharedSessionCache.get(key);
  if (!entry) {
    return null;
  }
  // Refresh recency so the least recently read links are evicted first.
  sharedSessionCache.delete(key);
  sharedSessionCache.set(key, entry);
  return entry;
}

function writeSharedSessionCache(
  shareToken: string,
  metadata: SharedSessionMetadata,
  messages: SharedTranscriptMessage[]
): void {
  const now = Date.now();
  pruneExpiredSharedSessionCache(now);
  const sizeBytes = estimateSharedSessionCacheSizeBytes(metadata, messages);
  if (sizeBytes > SHARED_SESSION_CACHE_MAX_ENTRY_BYTES) {
    // Oversized transcripts are still served to this caller, just never kept
    // in process memory.
    return;
  }
  const key = sharedSessionCacheKey(shareToken);
  deleteSharedSessionCacheEntry(key);
  sharedSessionCache.set(key, {
    metadata,
    messages,
    expiresAt: now + SHARED_SESSION_CACHE_TTL_MS,
    sizeBytes,
  });
  sharedSessionCacheTotalBytes += sizeBytes;
  while (
    sharedSessionCache.size > SHARED_SESSION_CACHE_MAX_ENTRIES ||
    sharedSessionCacheTotalBytes > SHARED_SESSION_CACHE_MAX_TOTAL_BYTES
  ) {
    const oldestKey = sharedSessionCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    deleteSharedSessionCacheEntry(oldestKey);
  }
}

/**
 * Drop one share token's cached transcript, or every cached transcript when no
 * token is named. Called when a share is created or revoked so the cache never
 * serves a link the worker just rotated out. In-flight reads that started
 * before the invalidation are fenced so they cannot repopulate the cache.
 */
export function invalidateSharedSessionCache(shareToken?: string): void {
  if (shareToken === undefined) {
    sharedSessionCache.clear();
    sharedSessionCacheTotalBytes = 0;
    for (const load of sharedSessionLoads) {
      load.invalidated = true;
    }
    return;
  }
  const key = sharedSessionCacheKey(shareToken);
  deleteSharedSessionCacheEntry(key);
  for (const load of sharedSessionLoads) {
    if (load.key === key) {
      load.invalidated = true;
    }
  }
}

function sharedSessionPaginationRequested(options: SharedSessionPageOptions | undefined): boolean {
  return options !== undefined && (options.cursor !== undefined || options.limit !== undefined);
}

function sliceSharedTranscript(
  messages: readonly SharedTranscriptMessage[],
  options: SharedSessionPageOptions | undefined
): { messages: SharedTranscriptMessage[]; nextCursor: number | null; hasMore: boolean } {
  if (!sharedSessionPaginationRequested(options)) {
    // Callers that do not request pagination keep the complete transcript they
    // received before pagination existed.
    return { messages: messages.slice(), nextCursor: null, hasMore: false };
  }
  const requestedLimit = options?.limit ?? SHARED_SESSION_DEFAULT_PAGE_LIMIT;
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(SHARED_SESSION_MAX_PAGE_LIMIT, Math.max(1, Math.trunc(requestedLimit)))
    : SHARED_SESSION_DEFAULT_PAGE_LIMIT;
  const requestedCursor = options?.cursor;
  const end =
    requestedCursor === undefined
      ? messages.length
      : Math.min(
          messages.length,
          Math.max(0, Number.isFinite(requestedCursor) ? Math.trunc(requestedCursor) : 0)
        );
  const start = Math.max(0, end - limit);
  return {
    messages: messages.slice(start, end),
    nextCursor: start > 0 ? start : null,
    hasMore: start > 0,
  };
}

function sameSharedSessionMetadata(a: SharedSessionMetadata, b: SharedSessionMetadata): boolean {
  return (
    a.title === b.title &&
    a.ownerName === b.ownerName &&
    a.gitUrl === b.gitUrl &&
    a.gitBranch === b.gitBranch &&
    a.createdAt === b.createdAt
  );
}

/**
 * A cached transcript is only served after the worker confirms the capability
 * still resolves. The metadata endpoint performs the same live share lookup as
 * the transcript read (public generation, revocation, deletion, blocked owner,
 * organization membership), so a revocation performed on another instance is
 * never masked by this instance's cache.
 */
async function validateCachedSharedSession(
  shareToken: string,
  cached: SharedSessionCacheEntry,
  budgetMs: number
): Promise<'live' | 'gone' | 'stale'> {
  try {
    const metadata = await fetchSharedSessionMetadata(shareToken, budgetMs);
    if (metadata === null) {
      invalidateSharedSessionCache(shareToken);
      return 'gone';
    }
    return sameSharedSessionMetadata(metadata, cached.metadata) ? 'live' : 'stale';
  } catch (error) {
    // A metadata lookup that exhausted the shared upstream budget must surface
    // as the retryable timeout instead of starting a fresh full read with a
    // second budget and holding the procedure past the client deadline.
    if (error instanceof ServiceFetchTimeoutError) {
      throw error;
    }
    // An unvalidated cache entry must never be served: fall through to the
    // full read so the caller sees its normal failure path.
    return 'stale';
  }
}

function sharedSessionReadFromTranscript(
  metadata: SharedSessionMetadata,
  messages: readonly SharedTranscriptMessage[],
  options: SharedSessionPageOptions | undefined
): SharedSessionRead {
  const page = sliceSharedTranscript(messages, options);
  return {
    metadata,
    messages: page.messages,
    transcriptUnavailable: false,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
  };
}

/**
 * Read a publicly shared session by its share token.
 *
 * Returns null when the token names no live share — expired, revoked, rotated
 * out by a newer link, or never valid. That is the one answer the viewer treats
 * as terminal, because retrying it cannot succeed.
 *
 * The snapshot is validated into renderable messages here, so every client of
 * this capability receives the same transcript the public web page shows. The
 * token is intentionally never included in errors or Sentry context.
 */
export async function fetchSharedSession(
  shareToken: string,
  options?: SharedSessionPageOptions
): Promise<SharedSessionRead | null> {
  // One upstream budget covers cache revalidation and any full read it falls
  // through to, so a cache hit never spends two budgets before its timeout.
  const startedAt = Date.now();
  const remainingBudgetMs = (): number =>
    Math.max(0, CONTROL_PLANE_UPSTREAM_BUDGET_MS - (Date.now() - startedAt));
  const cached = readSharedSessionCache(shareToken);
  if (cached) {
    const validation = await validateCachedSharedSession(shareToken, cached, remainingBudgetMs());
    if (validation === 'gone') {
      return null;
    }
    if (validation === 'live') {
      // Re-read after the validation await: an invalidation during the
      // metadata check removed or replaced the entry and must not be served.
      const current = readSharedSessionCache(shareToken);
      if (current) {
        return sharedSessionReadFromTranscript(current.metadata, current.messages, options);
      }
    }
    // The capability moved or could not be validated: fall through to a full
    // read instead of serving the unvalidated transcript.
  }

  const fence: SharedSessionLoadFence = {
    key: sharedSessionCacheKey(shareToken),
    invalidated: false,
  };
  sharedSessionLoads.add(fence);
  try {
    const shared = await fetchSharedSessionWithMetadata(shareToken, remainingBudgetMs());
    if (!shared) {
      return null;
    }

    if (shared.transcriptUnavailable || shared.snapshot === null) {
      // A valid capability whose snapshot read failed is not a dead link: the
      // metadata above resolved, so the viewer keeps the session and reports the
      // transcript as unavailable rather than claiming the link expired.
      return {
        metadata: shared.metadata,
        messages: [],
        transcriptUnavailable: true,
        nextCursor: null,
        hasMore: false,
      };
    }

    const messages = toSharedTranscriptMessages(shared.snapshot.messages);
    if (!fence.invalidated) {
      writeSharedSessionCache(shareToken, shared.metadata, messages);
    }
    return sharedSessionReadFromTranscript(shared.metadata, messages, options);
  } finally {
    sharedSessionLoads.delete(fence);
  }
}

export async function invalidateOrganizationSessionAccess(
  kiloUserId: string,
  organizationId: string,
  options?: { allSessions?: true }
): Promise<void> {
  if (!SESSION_INGEST_WORKER_URL) {
    throw new Error('SESSION_INGEST_WORKER_URL is not configured');
  }
  // The budget starts before the credential read, so a cold STS mint and the
  // fetch share `CONTROL_PLANE_UPSTREAM_BUDGET_MS` instead of adding up.
  const startedAt = Date.now();
  // Caller deadline, composed with the shared upstream budget by
  // `fetchWithinBudget`; the shorter budget wins, so a hung worker cannot
  // hold this past `CONTROL_PLANE_UPSTREAM_BUDGET_MS`.
  const signal = AbortSignal.timeout(30_000);
  const credential = await withinBudget(
    serviceSenderHeaders({
      sender: sessionIngestSender,
      variable: 'session ingest invalidate sender',
      label: 'session ingest invalidate',
      request: STS_SESSION_INGEST_SESSION_ACCESS_INVALIDATE,
      // Unreachable: the invalidate route is `admitSts`-only and has no legacy arm.
      legacyHeaders: async () => ({}),
    }),
    CONTROL_PLANE_UPSTREAM_BUDGET_MS
  );

  const init: RequestInit = {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...credential,
    },
    // Older workers ignore allSessions and still invalidate the named organization.
    body: JSON.stringify({ kiloUserId, organizationId, allSessions: options?.allSessions }),
    signal,
  };
  // An STS token is for this origin only; a redirect never carries it on.
  if (sessionIngestSender.kind === 'sts') init.redirect = 'error';

  const response = await fetchSessionIngest(
    `${sessionIngestInvalidateBaseUrl}/internal/session-access/invalidate`,
    init,
    Math.max(0, CONTROL_PLANE_UPSTREAM_BUDGET_MS - (Date.now() - startedAt))
  );

  if (!response.ok) {
    // The error body is never read: an idle upstream could trickle it past the
    // budget, and its text is upstream-controlled. Cancel it and name only the
    // status and the endpoint label.
    void response.body?.cancel().catch(() => undefined);
    const error = new Error(
      `Session access invalidation failed: ${response.status} from invalidate-session-access`
    );
    captureException(error, {
      tags: { source: 'session-ingest-client', endpoint: 'invalidate-session-access' },
      extra: { kiloUserId, organizationId, status: response.status },
    });
    throw error;
  }
  // Organization membership removal also closes the shares its sessions
  // published; the worker's live lookup enforces that on other instances, and
  // dropping this instance's cache makes the revocation immediate here too.
  invalidateSharedSessionCache();
}

/**
 * Delete a session via the session-ingest worker.
 *
 * The ingest worker owns the subtree deletion and storage cleanup.
 */
export async function deleteSession(
  sessionId: string,
  credential: SessionIngestUserCredential,
  options?: { personalCloudSessionId: string }
): Promise<'complete' | 'pending'> {
  if (!SESSION_INGEST_WORKER_URL) {
    throw new Error('SESSION_INGEST_WORKER_URL is not configured');
  }

  const { token, ...transport } = await sessionIngestUserBearer(credential);
  const sessionUrl = `${SESSION_INGEST_WORKER_URL}/api/session/${encodeURIComponent(sessionId)}`;
  const url =
    options === undefined
      ? sessionUrl
      : `${sessionUrl}/managed-personal?${new URLSearchParams({ cloudAgentSessionId: options.personalCloudSessionId })}`;

  const response = await fetchSessionIngest(url, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
      [SESSION_DELETE_ATTEMPT_ID_HEADER]: crypto.randomUUID(),
    },
    ...transport,
    ...(options === undefined ? {} : { redirect: 'error' as const }),
  });

  if (response.status === 404) {
    void response.body?.cancel().catch(() => undefined);
    invalidateSharedSessionCache();
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
  }

  if (response.status === 409) {
    const parsed = z
      .object({
        error: z.enum([
          WORKSPACE_REQUIRES_ROOT_SESSION,
          WORKSPACE_DELETING,
          WORKSPACE_IDENTITY_CONFLICT,
          SESSION_DELETE_RETRY,
          'worktree_deleting',
        ]),
      })
      .safeParse(
        await response
          .clone()
          .json()
          .catch(() => null)
      );
    if (parsed.success) {
      // A repeated write-write race is an upstream condition, not a workspace
      // conflict: the caller retries the same delete.
      if (parsed.data.error === SESSION_DELETE_RETRY) {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Session ingest delete was contended',
        });
      }
      throw new TRPCError({ code: 'CONFLICT', message: parsed.data.error });
    }
  }

  if (!response.ok) {
    throw await sessionIngestFailure(
      response,
      'delete',
      'Session ingest delete',
      sessionId,
      typeof credential !== 'string'
    );
  }
  void response.body?.cancel().catch(() => undefined);
  // Deletion revokes every share the session published, but the worker does
  // not name the tokens back to us, so drop the whole local cache.
  invalidateSharedSessionCache();
  return response.status === 202 ? 'pending' : 'complete';
}
