import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';

import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  AUTH_CLOCK_SKEW_SECONDS,
  syncSigningKey,
  verifySyncToken,
  type Principal,
} from '../auth';
import type { Env } from '../env';
import { principalSchema, sessionIDSchema, tenantSchema, userIDSchema } from '../protocol';
import {
  NOTIFICATIONS_TICKET_RESOURCE,
  PRESENCE_TICKET_RESOURCE,
  isOpaqueUtsTicket,
  redeemUtsTicket,
  relayTicketResource,
} from './uts-ticket';

export type LiveRole = 'runner' | 'viewer' | 'controller';
export type LiveAudience = 'session-relay' | 'session-presence' | 'session-notifications';

const MAX_TICKET_SECONDS = 120;
const numericDate = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const ticketSchema = z
  .strictObject({
    version: z.literal(1),
    aud: z.enum(['session-relay', 'session-presence', 'session-notifications']),
    env: z.string().min(1),
    tenant: tenantSchema,
    sessionID: sessionIDSchema.optional(),
    userID: userIDSchema,
    role: z.enum(['runner', 'viewer', 'controller']),
    /**
     * The UTS device/grant the ticket was redeemed from. Absent on a ticket this Worker minted
     * from a legacy sync grant; a socket keeps whichever value it opened with, and a
     * reauthorization must present the same one.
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
  .refine(ticket => ticket.aud !== 'session-notifications' || ticket.role === 'viewer');

export type LiveTicket = z.infer<typeof ticketSchema>;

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

/** What a ticket says about the socket it opens, before it is signed. */
export type TicketSubject = {
  audience: LiveAudience;
  role: LiveRole;
  tenant: Principal['tenant'];
  userID: string;
  sessionID?: string;
  sid?: string;
};

/**
 * Signs one ticket for `subject`. `expiresAt` is the deadline the caller has already bounded (the
 * parent grant's expiry, or now for a redeemed UTS ticket); the ticket never outlives it or the
 * two-minute ceiling.
 */
export async function issueTicket(
  env: Pick<Env, 'SESSION_SYNC_SECRET' | 'SECRETS_SOURCE' | 'STS' | 'ENVIRONMENT'>,
  subject: TicketSubject,
  expiresAt: number,
  ctx?: SecretsExecutionContext
): Promise<{ ticket: string; expiresAt: string }> {
  if (!env.ENVIRONMENT) {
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
    userID: subject.userID,
    role: subject.role,
    ...(subject.sid === undefined ? {} : { sid: subject.sid }),
    exp,
    iat: now,
  });
  if (!claims.success) {
    throw new LiveTicketError(400, 'invalid_request', 'The live ticket scope is invalid');
  }
  const ticket = await new SignJWT(claims.data)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .sign(await syncSigningKey(env, ctx));
  return { ticket, expiresAt: new Date(exp * 1000).toISOString() };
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
    throw new LiveTicketError(503, 'auth_unavailable', 'Authentication is temporarily unavailable');
  }
  const credential = await verifySyncToken(token, env, ctx).catch(() => {
    throw new LiveTicketError(503, 'auth_unavailable', 'Authentication is temporarily unavailable');
  });
  if (credential instanceof Response) {
    throw credential.status >= 500
      ? new LiveTicketError(503, 'auth_unavailable', 'Authentication is temporarily unavailable')
      : new LiveTicketError(401, 'invalid_grant', 'The sync grant is invalid or expired');
  }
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
  return issueTicket(
    env,
    {
      audience,
      role,
      tenant: bound.data.tenant,
      userID: bound.data.userID,
      ...(sessionID === undefined ? {} : { sessionID }),
      ...(credential.sid === undefined ? {} : { sid: credential.sid }),
    },
    credential.expiresAt,
    ctx
  );
}

/**
 * Turns a redeemed UTS live ticket into the Worker's own short-lived ticket. The redemption
 * already checked the grant's liveness and consumed the one-use value; this binds its account and
 * device/grant to the socket, the exact resource the caller is opening, and the role the caller
 * asked for (fixed by the socket, never by the ticket).
 */
export type RedeemedLiveTicket =
  | { ok: true; ticket: LiveTicket }
  | { ok: false; retryable: boolean };

export async function redeemLiveTicket(
  env: Env,
  token: string,
  audience: LiveAudience,
  role: LiveRole,
  sessionID?: string
): Promise<RedeemedLiveTicket> {
  if (!env.ENVIRONMENT) return { ok: false, retryable: false };
  const resource =
    audience === 'session-relay'
      ? sessionID === undefined
        ? undefined
        : relayTicketResource(sessionID)
      : audience === 'session-presence'
        ? PRESENCE_TICKET_RESOURCE
        : NOTIFICATIONS_TICKET_RESOURCE;
  if (resource === undefined) return { ok: false, retryable: false };
  const check = await redeemUtsTicket(env, token, resource);
  if (!check.ok) return { ok: false, retryable: check.retryable };
  const tenant = tenantSchema.safeParse(
    check.redemption.org === undefined
      ? { type: 'user', id: check.redemption.sub }
      : { type: 'organization', id: check.redemption.org }
  );
  if (!tenant.success) return { ok: false, retryable: false };
  const now = Math.floor(Date.now() / 1000);
  const claims = ticketSchema.safeParse({
    version: 1,
    aud: audience,
    env: env.ENVIRONMENT,
    tenant: tenant.data,
    ...(audience === 'session-relay' ? { sessionID } : {}),
    userID: check.redemption.sub,
    role,
    sid: check.redemption.sid,
    exp: now + MAX_TICKET_SECONDS,
    iat: now,
  });
  return claims.success ? { ok: true, ticket: claims.data } : { ok: false, retryable: false };
}

/**
 * What a caller expects of a ticket whose identity is not in the ticket itself: a UTS one-use
 * ticket names no role, session or tenant, so the socket supplies the role and session it is
 * opening and the redemption supplies the account.
 */
export type ExpectedTicket = { role: LiveRole; sessionID?: string };

/**
 * Verifies the Worker's own ticket, or redeems a UTS one-use ticket. The two formats never fall
 * back into each other: a signed JWT must verify as this Worker's ticket, and an opaque value must
 * redeem at UTS for exactly the expected resource.
 */
export async function verifyLiveTicket(
  token: string,
  env: Env,
  audience: LiveAudience,
  ctx?: SecretsExecutionContext,
  expected?: ExpectedTicket
): Promise<LiveTicket | undefined> {
  if (isOpaqueUtsTicket(token)) {
    if (expected === undefined) return undefined;
    const redeemed = await redeemLiveTicket(
      env,
      token,
      audience,
      expected.role,
      expected.sessionID
    );
    return redeemed.ok ? redeemed.ticket : undefined;
  }
  return verifyTicket(token, env, audience, ctx);
}

/** Relay and presence accept only short-lived, environment-bound tickets for their audience. */
export async function verifyTicket(
  token: string,
  env: Env,
  audience: LiveAudience,
  ctx?: SecretsExecutionContext
): Promise<LiveTicket | undefined> {
  if (!env.ENVIRONMENT) return undefined;
  const key = await syncSigningKey(env, ctx);
  let payload: unknown;
  try {
    ({ payload } = await jwtVerify(token, key, {
      algorithms: ['HS256'],
      audience,
      requiredClaims: ['iat', 'exp'],
    }));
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
  return parsed.data;
}
