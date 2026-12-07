import 'server-only';

import { TRPCError } from '@trpc/server';
import {
  KILO_WEB_CLIENT_ID,
  SESSION_INGEST_RENAME_NOTIFY_SCOPE,
  SESSION_INGEST_DELETE_SCOPE,
  UtsAccessTokenClaimsSchema,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { SESSION_INGEST_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { NEXTAUTH_URL, SESSION_INGEST_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  SESSION_INGEST_CREDENTIAL_UNAVAILABLE_MESSAGE,
  SessionIngestCredentialUnavailableError,
  type SessionIngestCredentialFailureStage,
} from '@kilocode/web-shared/lib/trpc/session-ingest-credential-unavailable';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { decodeJwt } from 'jose';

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

function claimsOf(token: string) {
  try {
    return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
  } catch {
    return undefined;
  }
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
 * A credential failure a retry may resolve: the authority read failed at this moment, or
 * the issuer did not mint the token. The answer is the typed retryable class, which keeps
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

/** The first claim the minted token did not carry as expected, or `undefined` when it carries all. */
function firstRejectedClaim(
  claims: ReturnType<typeof claimsOf>,
  expected: {
    issuer: string;
    environment: string;
    scope: string;
    sessionId: string;
    userId: string;
  }
): string | undefined {
  if (claims === undefined) return 'unreadable';
  if (claims.iss !== expected.issuer) return 'iss';
  if (claims.env !== expected.environment) return 'env';
  if (claims.client_id !== KILO_WEB_CLIENT_ID) return 'client_id';
  if (claims.aud !== SESSION_INGEST_AUDIENCE) return 'aud';
  if (claims.scope !== expected.scope) return 'scope';
  if (claims.sid !== expected.sessionId) return 'sid';
  if (claims.sub !== expected.userId) return 'sub';
  if (claims.org !== undefined) return 'org';
  if (claims.act !== undefined) return 'act';
  if (claims.req !== undefined) return 'req';
  if (claims.bot_user !== undefined) return 'bot_user';
  return undefined;
}

export async function sessionIngestUserCredential(
  ctx: Pick<
    TRPCContext,
    'user' | 'interactiveUtsBrowser' | 'headersList' | 'webSessionId' | 'webSessionPepper'
  >,
  organizationId: string | null,
  operation: Operation
): Promise<SessionIngestUserCredential> {
  const { scope } = OPERATIONS[operation];

  if (organizationId !== null || ctx.interactiveUtsBrowser !== true) {
    return ctx.user.id;
  }

  const cookieHeader = ctx.headersList?.get('cookie');
  const webSessionId = ctx.webSessionId;
  const webSessionPepper = ctx.webSessionPepper;
  if (!cookieHeader || webSessionId === undefined || webSessionPepper === undefined) {
    throw staleSession();
  }

  // `existing`: a live browser session keeps working while new issuance is off.
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (setup === null) {
    throw failedCredential(operation, 'configuration', 'browser_sessions_off');
  }
  if (SESSION_INGEST_WORKER_URL !== resourceOriginOf(setup.environment, SESSION_INGEST_AUDIENCE)) {
    throw failedCredential(operation, 'configuration', 'worker_url_mismatch');
  }

  const authority = await readBrowserAuthority(cookieHeader, NEXTAUTH_URL.startsWith('https://'));
  if (authority.kind === 'unavailable') {
    throw retryableCredential(operation, 'browser_authority', 'authority_unavailable');
  }
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== ctx.user.id
  ) {
    throw staleSession();
  }

  const credential = decodeBrowserSessionCookie(authority.credential);
  if (
    credential === null ||
    !isBrowserSessionBindingCurrent(credential.binding, webSessionPepper)
  ) {
    throw staleSession();
  }

  const mint = await setup.client.mintAccountToken(credential.handle, { scope });
  if (mint.kind === 'invalid_session') throw staleSession();
  if (mint.kind !== 'ok') {
    if (mint.kind === 'failed' && mint.httpStatus === 403) {
      throw refusedCredential(operation);
    }
    if (mint.kind === 'retryable') {
      throw retryableCredential(operation, 'mint', mint.reason, mint.retryAfterSeconds);
    }
    throw failedCredential(operation, 'mint', mint.reason);
  }

  // UTS returned the bearer over the pinned transport. The worker verifies its signature and liveness.
  const rejectedClaim = firstRejectedClaim(claimsOf(mint.value), {
    issuer: setup.issuer,
    environment: setup.environment,
    scope,
    sessionId: webSessionId,
    userId: ctx.user.id,
  });
  if (rejectedClaim !== undefined) {
    throw failedCredential(operation, 'claims', rejectedClaim);
  }
  return { token: mint.value };
}
