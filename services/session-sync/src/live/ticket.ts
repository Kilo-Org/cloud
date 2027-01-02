import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import {
  hostedRunnerInstanceIDSchema,
  SESSION_SYNC_LIVE_AUDIENCE,
  SESSION_SYNC_LIVE_PURPOSE,
  sessionSyncLiveRoleSchema,
  SESSION_SYNC_NOTIFICATION_RESOURCE,
  sessionSyncPresenceResource,
  sessionSyncRelayResource,
  type SessionSyncLiveRole,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { STS_UTS_TICKETS_REDEEM } from '@kilocode/sts-contracts/service-names';
import {
  isUtsTicket,
  redeemUtsTicket,
  UTS_TICKET_REDEEM_TIMEOUT_MS,
} from '@kilocode/worker-uts-auth/ticket';
import {
  runWithFeedAuthWaitUntil,
  stsFeedAuthFromEnv,
  userBearerFamily,
} from '@kilocode/worker-uts-auth';

import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  AUTH_CLOCK_SKEW_SECONDS,
  authorizeUtsAccount,
  exchangeRateLimitKey,
  syncSigningKey,
  verifyGrant,
  type Principal,
  type SyncCredential,
} from '../auth';
import type { Env } from '../env';
import { NOTIFICATION_SOCKET_CONTRACT } from '../notifications/protocol';
import { principalSchema, sessionIDSchema, tenantSchema, userIDSchema } from '../protocol';
import { requestMetrics } from '../metrics';
import { rateLimit } from '../rate-limit';
import { requireWebSocketUpgrade, socketTicket } from './protocol';

export type LiveRole = SessionSyncLiveRole;
export type LiveAudience =
  | 'session-relay'
  | 'session-presence'
  | typeof NOTIFICATION_SOCKET_CONTRACT.audience;

const MAX_TICKET_SECONDS = 120;
const LEGACY_TICKET_TYPE = 'JWT';
const SOCKET_HANDOFF_TYPE = 'session-sync-socket-handoff+jwt';
const COMMAND_HANDOFF_TYPE = 'session-sync-command-handoff+jwt';
const numericDate = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const ticketSchema = z
  .strictObject({
    version: z.literal(1),
    aud: z.enum(['session-relay', 'session-presence', NOTIFICATION_SOCKET_CONTRACT.audience]),
    env: z.string().min(1),
    tenant: tenantSchema,
    sessionID: sessionIDSchema.optional(),
    runnerInstanceID: hostedRunnerInstanceIDSchema.optional(),
    userID: userIDSchema,
    role: sessionSyncLiveRoleSchema,
    /**
     * The UTS device/grant the ticket was redeemed from. Only internal upgrade handoffs and
     * socket attachments carry it. A reauthorization must present the same device/grant.
     */
    sid: z.uuid().optional(),
    exp: numericDate,
    iat: numericDate,
  })
  .refine(ticket => ticket.exp > ticket.iat && ticket.exp - ticket.iat <= MAX_TICKET_SECONDS)
  .refine(
    ticket => principalSchema.safeParse({ userID: ticket.userID, tenant: ticket.tenant }).success
  )
  .refine(ticket =>
    ticket.aud === 'session-relay' ? ticket.sessionID !== undefined : ticket.sessionID === undefined
  )
  .refine(
    ticket =>
      ticket.aud !== NOTIFICATION_SOCKET_CONTRACT.audience ||
      ticket.role === NOTIFICATION_SOCKET_CONTRACT.role
  )
  .refine(
    ticket =>
      ticket.runnerInstanceID === undefined ||
      (ticket.aud === 'session-presence' && ticket.role === 'runner' && ticket.sid === undefined)
  );

export type LiveTicket = z.infer<typeof ticketSchema>;
const TICKET_IDENTITY_KEYS = (Object.keys(ticketSchema.shape) as (keyof LiveTicket)[]).filter(
  key => key !== 'iat' && key !== 'exp'
);

function sameClaimValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, index) => sameClaimValue(value, b[index]))
    );
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  const bKeys = Object.keys(bRecord);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every(key => Object.hasOwn(bRecord, key) && sameClaimValue(aRecord[key], bRecord[key]))
  );
}

/** Reauthorization can extend expiry, never change the socket's identity or capability. */
export function sameTicket(a: LiveTicket, b: LiveTicket): boolean {
  return TICKET_IDENTITY_KEYS.every(key => sameClaimValue(a[key], b[key]));
}

export class LiveTicketError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'LiveTicketError';
  }
}

type LiveTicketOperation =
  | 'ticket_claims'
  | 'sign_ticket'
  | 'mint_ticket'
  | 'mint_ticket_verify_grant'
  | 'verify_live_ticket_signing_key'
  | 'verify_ticket_signing_key'
  | 'redeem_live_ticket_feed_auth';

/**
 * Logs a dependency or configuration failure that is translated into a 503/retryable result.
 * Only bounded fields are emitted: never tickets, tokens, secrets, principals, or raw messages.
 */
function logLiveTicketDependencyFailure(operation: LiveTicketOperation, error?: unknown): void {
  console.error('Session sync live ticket dependency failure', {
    event: 'session_sync_live_ticket_dependency_failure',
    operation,
    errorClass:
      error === undefined
        ? 'ConfigurationError'
        : error instanceof Error
          ? error.name
          : typeof error,
  });
}

/** What a ticket says about the socket it opens, before it is signed. */
type TicketSubject = {
  audience: LiveAudience;
  role: LiveRole;
  tenant: Principal['tenant'];
  userID: string;
  sessionID?: string;
  sid?: string;
  runnerInstanceID?: LiveTicket['runnerInstanceID'];
};

function ticketClaims(
  env: Pick<Env, 'ENVIRONMENT'>,
  subject: TicketSubject,
  expiresAt: number
): LiveTicket {
  if (!env.ENVIRONMENT) {
    logLiveTicketDependencyFailure('ticket_claims');
    throw new LiveTicketError(503, 'auth_unavailable', 'Authentication is temporarily unavailable');
  }
  const now = Math.floor(Date.now() / 1000);
  const exp = Math.min(expiresAt, now + MAX_TICKET_SECONDS);
  if (exp <= now) {
    throw new LiveTicketError(401, 'invalid_grant', 'The sync grant is invalid or expired');
  }
  const claims = ticketSchema.safeParse({
    version: 1,
    aud: subject.audience,
    env: env.ENVIRONMENT,
    tenant: subject.tenant,
    ...(subject.sessionID === undefined ? {} : { sessionID: subject.sessionID }),
    ...(subject.runnerInstanceID === undefined
      ? {}
      : { runnerInstanceID: subject.runnerInstanceID }),
    userID: subject.userID,
    role: subject.role,
    ...(subject.sid === undefined ? {} : { sid: subject.sid }),
    exp,
    iat: now,
  });
  if (!claims.success) {
    throw new LiveTicketError(400, 'invalid_request', 'The live ticket scope is invalid');
  }
  return claims.data;
}

async function signTicket(
  env: Env,
  claims: LiveTicket,
  typ: string,
  ctx?: SecretsExecutionContext,
  key?: Uint8Array
): Promise<string> {
  try {
    return await new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256', typ })
      .sign(key ?? (await syncSigningKey(env, ctx)));
  } catch (error) {
    logLiveTicketDependencyFailure('sign_ticket', error);
    throw new LiveTicketError(503, 'auth_unavailable', 'Authentication is temporarily unavailable');
  }
}

/** Replaces the public one-use credential before crossing the Worker-to-DO boundary. */
export async function forwardLiveTicket(
  request: Request,
  env: Env,
  ticket: LiveTicket,
  ctx?: SecretsExecutionContext
): Promise<Request> {
  const headers = new Headers(request.headers);
  headers.set('authorization', `Bearer ${await signTicket(env, ticket, SOCKET_HANDOFF_TYPE, ctx)}`);
  return new Request(request, { headers });
}

/** A command RPC handoff is never a socket ticket, and never leaves the Worker. */
export async function issueCommandTicket(
  env: Env,
  { principal, expiresAt }: SyncCredential,
  audience: 'session-relay' | 'session-presence',
  sessionID?: string,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const claims = ticketClaims(
    env,
    {
      audience,
      role: 'controller',
      tenant: principal.tenant,
      userID: principal.userID,
      ...(sessionID === undefined ? {} : { sessionID }),
    },
    expiresAt
  );
  const token = await signTicket(env, claims, COMMAND_HANDOFF_TYPE, ctx);
  if (claims.exp * 1_000 <= Date.now()) {
    throw new LiveTicketError(401, 'invalid_grant', 'The sync grant is invalid or expired');
  }
  return token;
}

/** Exchanges the same, freshly verified grant that authorized the route. ACL checks precede this. */
export async function mintTicket(
  request: Request,
  env: Env,
  principal: Principal,
  audience: LiveAudience,
  role: LiveRole,
  sessionID?: string,
  ctx?: SecretsExecutionContext
): Promise<{ ticket: string; expiresAt: string }> {
  const token = extractBearerToken(request.headers.get('Authorization'));
  if (!token) throw new LiveTicketError(401, 'unauthenticated', 'A sync grant is required');
  if (!env.ENVIRONMENT) {
    logLiveTicketDependencyFailure('mint_ticket');
    throw new LiveTicketError(503, 'auth_unavailable', 'Authentication is temporarily unavailable');
  }
  // A UTS grant mints its own one-use ticket at the issuer; a direct access token must never
  // become a reusable Worker ticket. `POST /v1/auth/exchange` keeps returning the UTS credential
  // unchanged until the mobile client moves to issuer live tickets.
  if (userBearerFamily(token) === 'uts') {
    throw new LiveTicketError(401, 'invalid_grant', 'A legacy sync grant is required');
  }
  const credential = await verifyGrant(token, env, ctx).catch((error: unknown) => {
    logLiveTicketDependencyFailure('mint_ticket_verify_grant', error);
    throw new LiveTicketError(503, 'auth_unavailable', 'Authentication is temporarily unavailable');
  });
  const bound = principalSchema.safeParse(principal);
  if (
    !credential ||
    !bound.success ||
    credential.principal.userID !== bound.data.userID ||
    credential.principal.tenant.type !== bound.data.tenant.type ||
    credential.principal.tenant.id !== bound.data.tenant.id
  ) {
    throw new LiveTicketError(401, 'invalid_grant', 'The sync grant is invalid or expired');
  }
  return mintSignedLiveTicket(
    env,
    { principal: bound.data, expiresAt: credential.expiresAt },
    { audience, role, ...(sessionID === undefined ? {} : { sessionID }) },
    ctx
  );
}

/** Mints a ticket from a credential and signing key the route already verified. */
export async function mintTicketFromCredential(
  env: Env,
  credential: SyncCredential,
  audience: LiveAudience,
  role: LiveRole,
  sessionID?: string,
  ctx?: SecretsExecutionContext,
  signingKey?: Uint8Array
): Promise<{ ticket: string; expiresAt: string }> {
  return mintSignedLiveTicket(
    env,
    credential,
    { audience, role, ...(sessionID === undefined ? {} : { sessionID }) },
    ctx,
    signingKey
  );
}

export async function mintCloudAgentRunnerTicket(
  env: Env,
  credential: SyncCredential & { instanceID: NonNullable<LiveTicket['runnerInstanceID']> },
  ctx?: SecretsExecutionContext
): Promise<{ ticket: string; expiresAt: string }> {
  try {
    return await mintSignedLiveTicket(
      env,
      credential,
      { audience: 'session-presence', role: 'runner', runnerInstanceID: credential.instanceID },
      ctx
    );
  } catch (error) {
    console.warn({
      event: 'cloud_agent_presence_runner_ticket_failed',
      code: error instanceof LiveTicketError ? error.code : 'internal_error',
    });
    throw error;
  }
}

async function mintSignedLiveTicket(
  env: Env,
  { principal, expiresAt }: SyncCredential,
  scope: Omit<TicketSubject, 'tenant' | 'userID' | 'sid'>,
  ctx?: SecretsExecutionContext,
  key?: Uint8Array
): Promise<{ ticket: string; expiresAt: string }> {
  const claims = ticketClaims(
    env,
    {
      ...scope,
      tenant: principal.tenant,
      userID: principal.userID,
    },
    expiresAt
  );
  return {
    ticket: await signTicket(env, claims, LEGACY_TICKET_TYPE, ctx, key),
    expiresAt: new Date(claims.exp * 1000).toISOString(),
  };
}

/** Consumes a credential only for the exact socket resource and role it was issued for. */
export type RedeemedLiveTicket =
  | { ok: true; ticket: LiveTicket }
  | { ok: false; retryable: boolean };

export async function redeemLiveTicket(
  env: Env,
  token: string,
  audience: LiveAudience,
  role: LiveRole,
  sessionID?: string,
  ctx?: SecretsExecutionContext
): Promise<RedeemedLiveTicket> {
  if (!env.ENVIRONMENT || !isUtsTicket(token)) return { ok: false, retryable: false };
  const resource =
    audience === 'session-relay'
      ? sessionID === undefined
        ? undefined
        : await sessionSyncRelayResource(role, sessionID)
      : audience === 'session-presence'
        ? sessionSyncPresenceResource(role)
        : audience === NOTIFICATION_SOCKET_CONTRACT.audience
          ? role === NOTIFICATION_SOCKET_CONTRACT.role
            ? SESSION_SYNC_NOTIFICATION_RESOURCE
            : undefined
          : undefined;
  if (resource === undefined) return { ok: false, retryable: false };
  // A deployment without the binding refuses every ticket: no ticket is ever accepted without
  // a redemption, and the legacy path is unchanged.
  const binding = env.UTS_TICKETS;
  if (binding === undefined) return { ok: false, retryable: false };
  // Production carries the caller's STS token; a deployment without STS keeps the binding-only call.
  const mint = stsFeedAuthFromEnv(env, env.ENVIRONMENT, 'session-sync', STS_UTS_TICKETS_REDEEM);
  let auth: string | undefined;
  if (mint !== undefined) {
    const signal = AbortSignal.timeout(UTS_TICKET_REDEEM_TIMEOUT_MS);
    try {
      auth =
        ctx === undefined
          ? await mint(signal)
          : await runWithFeedAuthWaitUntil(
              mint,
              work => ctx.waitUntil(work),
              () => mint(signal)
            );
    } catch (error) {
      logLiveTicketDependencyFailure('redeem_live_ticket_feed_auth', error);
      return { ok: false, retryable: true };
    }
  }
  const check = await redeemUtsTicket(
    binding,
    token,
    {
      audience: SESSION_SYNC_LIVE_AUDIENCE,
      purpose: SESSION_SYNC_LIVE_PURPOSE,
      resource,
    },
    auth
  );
  if (check.kind === 'invalid') return { ok: false, retryable: false };
  if (check.kind === 'unavailable') return { ok: false, retryable: check.retryable };
  if (check.accountId.length > 255) return { ok: false, retryable: false };
  const tenant = tenantSchema.safeParse(
    check.organizationId === null
      ? { type: 'user', id: check.accountId }
      : { type: 'organization', id: check.organizationId }
  );
  if (!tenant.success) return { ok: false, retryable: false };
  const now = Math.floor(Date.now() / 1000);
  const claims = ticketSchema.safeParse({
    version: 1,
    aud: audience,
    env: env.ENVIRONMENT,
    tenant: tenant.data,
    ...(audience === 'session-relay' ? { sessionID } : {}),
    userID: check.accountId,
    role,
    sid: check.sid,
    exp: now + MAX_TICKET_SECONDS,
    iat: now,
  });
  return claims.success ? { ok: true, ticket: claims.data } : { ok: false, retryable: false };
}

/** Route-specific socket scope parsed before an opaque ticket is redeemed. */
export type SocketTicketScope = { role: LiveRole; sessionID?: string };

export type AuthorizedSocketTicket = {
  ticket: LiveTicket;
  /** Original request for legacy tickets; signed handoff request for redeemed UTS tickets. */
  request: Request;
};

function socketTicketError(code: string, message: string, status: number): Response {
  return Response.json(
    { error: { code, message } },
    { status, headers: { 'cache-control': 'no-store' } }
  );
}

/** Starts a speculative check immediately, turning synchronous throws into rejections too. */
function startSocketCheck<T>(check: () => Promise<T>): Promise<T> {
  try {
    return check();
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Authenticates a WebSocket upgrade through the shared ticket pipeline: upgrade check, ticket
 * extraction, opaque UTS redemption, rate limiting, account authorization, optional
 * route-specific authorization, and signed handoff forwarding before crossing into a DO.
 */
export async function authorizeSocketTicket(
  request: Request,
  env: Env,
  options: {
    audience: LiveAudience;
    invalidMessage: string;
    scope: () => SocketTicketScope | Response;
    legacySessionID?: string;
    authorize?: (ticket: LiveTicket) => Promise<Response | undefined>;
    ctx?: SecretsExecutionContext;
  }
): Promise<AuthorizedSocketTicket | Response> {
  const upgradeRequired = requireWebSocketUpgrade(request);
  if (upgradeRequired) return upgradeRequired;
  const token = socketTicket(request);
  const invalid = () => socketTicketError('invalid_ticket', options.invalidMessage, 401);
  if (!token) return invalid();
  const ipDenied = await rateLimit(
    env.EXCHANGE_IP_LIMITER,
    `ticket:${exchangeRateLimitKey(request)}`
  );
  if (ipDenied) return ipDenied;
  if (isUtsTicket(token)) {
    const scope = options.scope();
    if (scope instanceof Response) return scope;
    const redeemed = await redeemLiveTicket(
      env,
      token,
      options.audience,
      scope.role,
      scope.sessionID,
      options.ctx
    );
    if (!redeemed.ok) {
      return redeemed.retryable
        ? socketTicketError('auth_unavailable', 'Authentication is temporarily unavailable', 503)
        : invalid();
    }
    const ticket = redeemed.ticket;
    const metrics = requestMetrics(request);
    if (metrics) metrics.tenant = ticket.tenant.type;
    // The checks share the redeemed ticket and run concurrently; denial precedence stays
    // user limiter, account, then route. Rejection handlers are attached as each starts so a
    // speculative failure is consumed even when an earlier denial wins.
    const userLimit = startSocketCheck(() => rateLimit(env.USER_REQUEST_LIMITER, ticket.userID));
    const accountDenial = startSocketCheck(() => authorizeUtsAccount(env, ticket));
    const routeDenial = startSocketCheck(() =>
      options.authorize ? options.authorize(ticket) : Promise.resolve(undefined)
    );
    void userLimit.catch(() => undefined);
    void accountDenial.catch(() => undefined);
    void routeDenial.catch(() => undefined);
    const userDenied = await userLimit;
    if (userDenied) return userDenied;
    const account = await accountDenial;
    if (account) return account;
    const route = await routeDenial;
    if (route) return route;
    return {
      ticket,
      request: await forwardLiveTicket(request, env, ticket, options.ctx),
    };
  }
  let ticket: LiveTicket | undefined;
  try {
    ticket = await verifyTicket(token, env, options.audience, options.ctx);
  } catch (error) {
    if (!(error instanceof LiveTicketError)) throw error;
    return socketTicketError(error.code, error.message, error.status);
  }
  if (!ticket) return invalid();
  const metrics = requestMetrics(request);
  if (metrics) metrics.tenant = ticket.tenant.type;
  if (options.legacySessionID !== undefined && ticket.sessionID !== options.legacySessionID) {
    return invalid();
  }
  const denied =
    (await rateLimit(env.USER_REQUEST_LIMITER, ticket.userID)) ??
    (options.authorize ? await options.authorize(ticket) : undefined);
  if (denied) return denied;
  return { ticket, request };
}

/** A renewal distinguishes definitive credential rejections from transient auth dependency outages. */
export type VerifiedLiveTicket =
  | { ok: true; ticket: LiveTicket }
  | { ok: false; retryable: boolean };

/** A socket renews only in its original credential family, for the same identity and role. */
export async function verifyLiveTicket(
  token: string,
  env: Env,
  expected: LiveTicket,
  ctx?: SecretsExecutionContext
): Promise<VerifiedLiveTicket> {
  if (expected.sid === undefined) {
    if (!env.ENVIRONMENT) return { ok: false, retryable: false };
    let key: Uint8Array;
    try {
      key = await syncSigningKey(env, ctx);
    } catch (error) {
      logLiveTicketDependencyFailure('verify_live_ticket_signing_key', error);
      return { ok: false, retryable: true };
    }
    const ticket = await verifySignedTicket(token, env, key, expected.aud);
    return ticket && sameTicket(expected, ticket)
      ? { ok: true, ticket }
      : { ok: false, retryable: false };
  }
  if (!env.ENVIRONMENT || !isUtsTicket(token) || env.UTS_TICKETS === undefined) {
    return { ok: false, retryable: false };
  }
  const redeemed = await redeemLiveTicket(
    env,
    token,
    expected.aud,
    expected.role,
    expected.sessionID,
    ctx
  );
  if (!redeemed.ok) return { ok: false, retryable: redeemed.retryable };
  if (!sameTicket(expected, redeemed.ticket)) return { ok: false, retryable: false };
  // The account check runs only for a ticket that redeemed and kept expected's Principal, so an
  // invalid, replayed, or wrong-device ticket never opens an account database connection.
  const denied = await authorizeUtsAccount(env, redeemed.ticket);
  if (denied) {
    return { ok: false, retryable: denied.status >= 500 || denied.status === 429 };
  }
  return { ok: true, ticket: redeemed.ticket };
}

async function verifySignedTicket(
  token: string,
  env: Env,
  key: Uint8Array,
  audience: LiveAudience,
  source: 'client' | 'upgrade' | 'command' = 'client'
): Promise<LiveTicket | undefined> {
  let payload: unknown;
  let type: string | undefined;
  try {
    const verified = await jwtVerify(token, key, {
      algorithms: ['HS256'],
      audience,
      requiredClaims: ['iat', 'exp'],
    });
    payload = verified.payload;
    type = verified.protectedHeader.typ;
  } catch {
    return undefined;
  }
  const parsed = ticketSchema.safeParse(payload);
  if (
    !parsed.success ||
    parsed.data.aud !== audience ||
    parsed.data.env !== env.ENVIRONMENT ||
    parsed.data.iat > Math.floor(Date.now() / 1000) + AUTH_CLOCK_SKEW_SECONDS
  ) {
    return undefined;
  }
  const ticket = parsed.data;
  if (type === LEGACY_TICKET_TYPE && ticket.sid === undefined) return ticket;
  if (source === 'command' && type === COMMAND_HANDOFF_TYPE && ticket.sid === undefined)
    return ticket;
  if (source === 'upgrade' && type === SOCKET_HANDOFF_TYPE && ticket.sid !== undefined) {
    return ticket;
  }
  return undefined;
}

/** Public signed tickets are legacy only; handoff types are confined to their internal entrypoints. */
export async function verifyTicket(
  token: string,
  env: Env,
  audience: LiveAudience,
  ctx?: SecretsExecutionContext,
  source: 'client' | 'upgrade' | 'command' = 'client'
): Promise<LiveTicket | undefined> {
  if (!env.ENVIRONMENT) return undefined;
  let key: Uint8Array;
  try {
    key = await syncSigningKey(env, ctx);
  } catch (error) {
    logLiveTicketDependencyFailure('verify_ticket_signing_key', error);
    throw new LiveTicketError(503, 'auth_unavailable', 'Authentication is temporarily unavailable');
  }
  return verifySignedTicket(token, env, key, audience, source);
}
