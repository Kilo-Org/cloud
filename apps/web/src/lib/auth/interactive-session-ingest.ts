import 'server-only';

import { TRPCError } from '@trpc/server';
import {
  SESSION_INGEST_RENAME_NOTIFY_SCOPE,
  SESSION_INGEST_DELETE_SCOPE,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { SESSION_INGEST_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { SESSION_INGEST_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  SESSION_INGEST_CREDENTIAL_UNAVAILABLE_MESSAGE,
  SessionIngestCredentialUnavailableError,
  type SessionIngestCredentialFailureStage,
} from '@kilocode/web-shared/lib/trpc/session-ingest-credential-unavailable';
import {
  existingBrowserSessionSetup,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';

const OPERATIONS = {
  read: { scope: 'session-ingest:sessions.read' },
  share: { scope: 'session-ingest:sessions.share' },
  delete: { scope: SESSION_INGEST_DELETE_SCOPE },
  renameNotify: { scope: SESSION_INGEST_RENAME_NOTIFY_SCOPE },
} as const;

type Operation = keyof typeof OPERATIONS;

export type SessionIngestUserCredential = string | { token: string };

function staleSession() {
  return new TRPCError({
    code: 'UNAUTHORIZED',
    message: 'Session Ingest requires a current browser session',
  });
}

/**
 * One line per failed interactive credential: the operation, the step that refused and
 * that step's own reason. No user, session, cookie, claim or token value is read, so the
 * line stays countable in Axiom without carrying a credential.
 */
function countCredentialFailure(
  operation: Operation,
  stage: SessionIngestCredentialFailureStage,
  reason: string,
  retryAfterSeconds: number | null = null
): void {
  try {
    console.log(
      JSON.stringify({
        type: 'session_ingest_credential_unavailable',
        operation,
        stage,
        reason,
        ...(retryAfterSeconds === null ? {} : { retryAfterSeconds }),
      })
    );
  } catch {
    // Logging must never throw into the request path.
  }
}

/**
 * A credential failure a retry may resolve: the issuer or its key did not answer this
 * moment. The answer is the typed retryable class, which keeps
 * the issuer's `Retry-After`. Only the confirmed rate limit is then left out of the
 * error tracker; every other reason keeps reporting (see the shared predicate).
 */
function retryableCredential(
  operation: Operation,
  stage: SessionIngestCredentialFailureStage,
  reason: string,
  retryAfterSeconds: number | null = null
): SessionIngestCredentialUnavailableError {
  countCredentialFailure(operation, stage, reason, retryAfterSeconds);
  return new SessionIngestCredentialUnavailableError(stage, reason, retryAfterSeconds);
}

/**
 * A credential failure a retry cannot fix: a misconfiguration, an unexpected issuer
 * answer or a rejected assertion. It keeps the plain error, so the server Sentry
 * `beforeSend` still reports a defect, and the line above keeps it countable.
 */
function failedCredential(
  operation: Operation,
  stage: SessionIngestCredentialFailureStage,
  reason: string
): TRPCError {
  countCredentialFailure(operation, stage, reason);
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: SESSION_INGEST_CREDENTIAL_UNAVAILABLE_MESSAGE,
  });
}

/** A refused authorization: the issuer or the account will not issue this scope. */
function refusedCredential(operation: Operation): TRPCError {
  countCredentialFailure(operation, 'mint', 'refused');
  return new TRPCError({
    code: 'FORBIDDEN',
    message: 'Session Ingest authorization was refused',
  });
}

/**
 * Select the credential a Session Ingest request should present for `operation`.
 *
 * When `organizationId` is non-null or `ctx.interactiveUtsBrowser` is not `true`, this
 * returns the raw `ctx.user.id` string without minting a token. Otherwise the
 * authenticated-browser path requires both `ctx.webSessionId` and `ctx.utsBrowserSession`;
 * if either is missing it throws the stale-session error. That path reads
 * `existingBrowserSessionSetup()`, requires `SESSION_INGEST_WORKER_URL` to match the
 * configured environment origin for `SESSION_INGEST_AUDIENCE`, and mints a bearer scoped to
 * the operation's target scope via `mintFromRequestSession`.
 *
 * Returns `{ token }` for a minted bearer. A `mintFromRequestSession` result of
 * `invalid_session` throws the stale-session error, `retryable` throws the retryable
 * unavailable error (preserving any `Retry-After`), `refused` throws forbidden for
 * `denied` and a non-retryable failure error otherwise, and any other failure throws a
 * non-retryable error.
 */
export async function sessionIngestUserCredential(
  ctx: Pick<TRPCContext, 'user' | 'interactiveUtsBrowser' | 'webSessionId' | 'utsBrowserSession'>,
  organizationId: string | null,
  operation: Operation
): Promise<SessionIngestUserCredential> {
  const { scope } = OPERATIONS[operation];

  if (organizationId !== null || ctx.interactiveUtsBrowser !== true) {
    return ctx.user.id;
  }

  const webSessionId = ctx.webSessionId;
  const session = ctx.utsBrowserSession;
  if (webSessionId === undefined || session === undefined) {
    throw staleSession();
  }

  // `existing`: a live browser session keeps working while new issuance is off.
  const setup = existingBrowserSessionSetup();
  if (setup === null) {
    throw failedCredential(operation, 'configuration', 'browser_sessions_off');
  }
  if (SESSION_INGEST_WORKER_URL !== resourceOriginOf(setup.environment, SESSION_INGEST_AUDIENCE)) {
    throw failedCredential(operation, 'configuration', 'worker_url_mismatch');
  }

  // The context creation already resolved the scoped authority, its family, its account and
  // the pepper binding, and the session carries the handle and hard expiry, so the mint
  // re-reads neither the authority nor the issuer session.
  const mint = await mintFromRequestSession({
    session,
    userId: ctx.user.id,
    webSessionId,
    target: { scope },
    setup,
  });
  if (mint.kind === 'invalid_session') throw staleSession();
  if (mint.kind === 'retryable') {
    throw retryableCredential(
      operation,
      'mint',
      mint.reason ?? 'unavailable',
      mint.retryAfterSeconds
    );
  }
  if (mint.kind === 'refused') {
    if (mint.reason === 'denied') throw refusedCredential(operation);
    if (mint.rejectedClaim !== undefined) {
      throw failedCredential(operation, 'claims', mint.rejectedClaim);
    }
    throw failedCredential(operation, 'mint', mint.error ?? mint.detail ?? 'unavailable');
  }
  // UTS returned the bearer over the pinned transport. The worker verifies its signature and liveness.
  return { token: mint.token };
}
