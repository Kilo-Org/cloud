import {
  SESSION_SYNC_LIVE_AUDIENCE,
  SESSION_SYNC_NOTIFICATION_RESOURCE,
  sessionSyncPresenceResource,
  sessionSyncRelayResource,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { app } from '../app';
import * as auth from '../auth';
import { authorize, verifyGrant } from '../auth';
import type { Env } from '../env';
import { NOTIFICATION_SOCKET_CONTRACT } from '../notifications/protocol';
import type { Principal } from '../protocol';
import { testEnv } from '../../test/helpers';
import { stsBinding } from '../../test/sts-fixture';
import {
  authorizeSocketTicket,
  LiveTicketError,
  forwardLiveTicket,
  issueCommandTicket,
  mintTicket,
  redeemLiveTicket,
  sameTicket,
  ticketSchema,
  verifyLiveTicket,
  verifyTicket,
  type LiveRole,
  type LiveTicket,
} from './ticket';
import { isUtsTicket } from '@kilocode/worker-uts-auth/ticket';
import type { MintRequest } from '@kilocode/sts-contracts';

const SECRET = 'synthetic-live-ticket-signing-key-0123456789';
const USER = 'usr-ticket-owner';
const ORG = '00000000-0000-4000-8000-000000000001';
const SESSION = 'ses_ticket_security';
const principal: Principal = { userID: USER, tenant: { type: 'user', id: USER } };
const env: Env = {
  ...testEnv,
  STS: stsBinding({ SESSION_SYNC_SECRET: SECRET, NEXTAUTH_SECRET: SECRET }),
  ENVIRONMENT: 'development',
};
const nowSeconds = () => Math.floor(Date.now() / 1000);

function sign(claims: Record<string, unknown>, secret = SECRET, alg = 'HS256') {
  return new SignJWT(claims)
    .setProtectedHeader({ alg, typ: 'JWT' })
    .sign(new TextEncoder().encode(secret));
}

function grant(overrides: Record<string, unknown> = {}) {
  const now = nowSeconds();
  return sign({
    version: 1,
    iss: 'session-sync',
    aud: 'session-sync',
    env: 'development',
    sub: USER,
    tenant: principal.tenant,
    iat: now,
    exp: now + 300,
    ...overrides,
  });
}

function request(token: string) {
  return new Request('https://session-sync.test/v1/sessions/ses_ticket_security/live-ticket', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
}

function ticketClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = nowSeconds();
  return {
    version: 1,
    aud: 'session-relay',
    env: 'development',
    tenant: principal.tenant,
    sessionID: SESSION,
    userID: USER,
    role: 'viewer',
    iat: now,
    exp: now + 120,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushUntil(predicate: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  throw new Error('Expected deferred callbacks to start');
}

async function verified(token: string): Promise<LiveTicket> {
  const claims = await verifyTicket(token, env, 'session-relay');
  if (!claims) throw new Error('Expected a valid ticket');
  return claims;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('live tickets', () => {
  it('binds notification tickets to the shared notification socket contract', () => {
    const now = nowSeconds();
    const claims = {
      version: 1,
      aud: NOTIFICATION_SOCKET_CONTRACT.audience,
      env: 'development',
      tenant: principal.tenant,
      userID: USER,
      iat: now,
      exp: now + 120,
    };
    expect(NOTIFICATION_SOCKET_CONTRACT).toEqual({
      audience: 'session-notifications',
      role: 'viewer',
    });
    expect(
      ticketSchema.safeParse({ ...claims, role: NOTIFICATION_SOCKET_CONTRACT.role }).success
    ).toBe(true);
    expect(ticketSchema.safeParse({ ...claims, role: 'runner' }).success).toBe(false);
    expect(ticketSchema.safeParse({ ...claims, role: 'controller' }).success).toBe(false);
    expect(SESSION_SYNC_NOTIFICATION_RESOURCE).toBe(
      `notifications:${NOTIFICATION_SOCKET_CONTRACT.role}`
    );
  });

  it.each([0, 5, 6])('allows at most five seconds of ticket issue-time skew: %s', async skew => {
    const now = nowSeconds();
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    const token = await sign(ticketClaims({ iat: now + skew, exp: now + 120 }));
    const result = await verifyTicket(token, env, 'session-relay');
    if (skew <= 5) {
      expect(result).toMatchObject({ userID: USER, iat: now + skew });
    } else {
      expect(result).toBeUndefined();
    }
  });

  it('does not apply issue-time leeway to grant or ticket expiration', async () => {
    const now = nowSeconds();
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    expect(await verifyGrant(await grant({ iat: now - 60, exp: now - 1 }), env)).toBeUndefined();
    expect(
      await verifyTicket(
        await sign(ticketClaims({ iat: now - 60, exp: now - 1 })),
        env,
        'session-relay'
      )
    ).toBeUndefined();
  });

  it.each<LiveRole>(['runner', 'viewer', 'controller'])(
    'mints a relay %s ticket bounded to two minutes',
    async role => {
      const before = nowSeconds();
      const minted = await mintTicket(
        request(await grant()),
        env,
        principal,
        'session-relay',
        role,
        SESSION
      );
      const claims = await verified(minted.ticket);
      expect(claims).toMatchObject({
        version: 1,
        aud: 'session-relay',
        env: env.ENVIRONMENT,
        tenant: principal.tenant,
        userID: USER,
        sessionID: SESSION,
        role,
      });
      expect(claims.iat).toBeGreaterThanOrEqual(before);
      expect(claims.exp - claims.iat).toBe(120);
      expect(minted.expiresAt).toBe(new Date(claims.exp * 1000).toISOString());
    }
  );

  it('never outlives the original grant', async () => {
    const deadline = nowSeconds() + 30;
    const minted = await mintTicket(
      request(await grant({ exp: deadline })),
      env,
      principal,
      'session-relay',
      'viewer',
      SESSION
    );
    expect((await verified(minted.ticket)).exp).toBe(deadline);
  });

  it.each<LiveRole>(['runner', 'viewer', 'controller'])(
    'mints a user-scoped presence %s ticket',
    async role => {
      const minted = await mintTicket(
        request(await grant()),
        env,
        principal,
        'session-presence',
        role
      );
      const claims = await verifyTicket(minted.ticket, env, 'session-presence');
      expect(claims).toMatchObject({
        userID: USER,
        role,
        aud: 'session-presence',
      });
      expect(claims).not.toHaveProperty('sessionID');
      expect(await verifyTicket(minted.ticket, env, 'session-relay')).toBeUndefined();
    }
  );

  it('preserves organization tenant binding', async () => {
    const member: Principal = { userID: USER, tenant: { type: 'organization', id: ORG } };
    const minted = await mintTicket(
      request(await grant({ tenant: member.tenant })),
      env,
      member,
      'session-relay',
      'controller',
      SESSION
    );
    expect((await verified(minted.ticket)).tenant).toEqual(member.tenant);
  });

  it.each<[string, Principal]>([
    ['changed user', { userID: 'usr-other', tenant: { type: 'organization', id: ORG } }],
    ['changed tenant', { userID: USER, tenant: { type: 'organization', id: ORG } }],
    ['invalid personal binding', { userID: USER, tenant: { type: 'user', id: 'usr-other' } }],
  ])('rechecks the grant against the route principal: %s', async (_name, changed) => {
    await expect(
      mintTicket(request(await grant()), env, changed, 'session-relay', 'viewer', SESSION)
    ).rejects.toMatchObject({ status: 401, code: 'invalid_grant' });
  });

  it.each<[string, () => Record<string, unknown>]>([
    ['expired', () => ({ iat: nowSeconds() - 60, exp: nowSeconds() - 1 })],
    ['future issued', () => ({ iat: nowSeconds() + 60 })],
    ['wrong environment', () => ({ env: 'production' })],
    ['unknown claim', () => ({ owner: true })],
    ['overlong lifetime', () => ({ exp: nowSeconds() + 1000 })],
  ])('refuses to mint from a %s grant', async (_name, overrides) => {
    await expect(
      mintTicket(
        request(await grant(overrides())),
        env,
        principal,
        'session-relay',
        'viewer',
        SESSION
      )
    ).rejects.toMatchObject({ status: 401, code: 'invalid_grant' });
  });

  it('requires a sync grant even with an already supplied principal', async () => {
    await expect(
      mintTicket(
        new Request('https://session-sync.test'),
        env,
        principal,
        'session-relay',
        'viewer',
        SESSION
      )
    ).rejects.toBeInstanceOf(LiveTicketError);
  });

  it('requires grants to be bound to the configured environment', async () => {
    const token = await grant({ env: 'development' });
    expect(await authorize(request(token), env)).toEqual(principal);
    expect(await verifyGrant(token, env)).toMatchObject({ principal });
    expect(
      await mintTicket(request(token), env, principal, 'session-relay', 'runner', SESSION)
    ).toHaveProperty('ticket');
    for (const binding of [undefined, 'production']) {
      const invalid = await grant({ env: binding });
      expect(await authorize(request(invalid), env)).toBeInstanceOf(Response);
      expect(await verifyGrant(invalid, env)).toBeUndefined();
      await expect(
        mintTicket(request(invalid), env, principal, 'session-relay', 'runner', SESSION)
      ).rejects.toMatchObject({ status: 401, code: 'invalid_grant' });
    }
  });

  it.each([
    ['session-scoped controller presence', 'session-presence', 'controller', SESSION],
    ['session-scoped presence', 'session-presence', 'runner', SESSION],
    ['relay without session', 'session-relay', 'viewer', undefined],
  ] as const)('rejects invalid mint scope: %s', async (_name, audience, role, sessionID) => {
    await expect(
      mintTicket(request(await grant()), env, principal, audience, role, sessionID)
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
  });

  it('requires a configured environment and strong signing secret', async () => {
    const req = request(await grant());
    await expect(
      mintTicket(
        req,
        { ...env, ENVIRONMENT: undefined },
        principal,
        'session-relay',
        'viewer',
        SESSION
      )
    ).rejects.toMatchObject({ status: 503, code: 'auth_unavailable' });
    await expect(
      mintTicket(
        req,
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          ...env,
          STS: stsBinding({ SESSION_SYNC_SECRET: 'weak', NEXTAUTH_SECRET: SECRET }),
        },
        principal,
        'session-relay',
        'viewer',
        SESSION
      )
    ).rejects.toMatchObject({ status: 503, code: 'auth_unavailable' });
  });

  it.each<[string, Record<string, unknown>]>([
    ['another audience', { aud: 'session-sync' }],
    ['an audience array', { aud: ['session-relay'] }],
    ['another environment', { env: 'production' }],
    ['a missing environment', { env: undefined }],
    ['a future issue time', { iat: nowSeconds() + 60 }],
    ['a fractional issue time', { iat: nowSeconds() - 0.5 }],
    ['an expired ticket', { iat: nowSeconds() - 120, exp: nowSeconds() - 1 }],
    ['a missing expiry', { exp: undefined }],
    ['a lifetime above two minutes', { exp: nowSeconds() + 1000 }],
    ['an invalid role', { role: 'owner' }],
    ['another user personal tenant', { userID: 'usr-other' }],
    ['a malformed tenant', { tenant: { type: 'organization', id: 'not-a-uuid' } }],
    ['an extra tenant field', { tenant: { ...principal.tenant, role: 'owner' } }],
    ['a missing session', { sessionID: undefined }],
    ['a malformed session', { sessionID: 'invalid' }],
    ['an unknown claim', { admin: true }],
    ['another version', { version: 2 }],
    ['session-scoped controller presence', { aud: 'session-presence', role: 'controller' }],
    ['session-scoped presence', { aud: 'session-presence' }],
  ])('rejects signed tickets with %s', async (_name, overrides) => {
    const token = await sign(ticketClaims(overrides));
    const audience = overrides.aud === 'session-presence' ? 'session-presence' : 'session-relay';
    expect(await verifyTicket(token, env, audience)).toBeUndefined();
  });

  it('rejects forgery, algorithm confusion, sync grants, and cross-audience reuse', async () => {
    expect(
      await verifyTicket(await sign(ticketClaims(), `${SECRET}-wrong`), env, 'session-relay')
    ).toBeUndefined();
    expect(
      await verifyTicket(await sign(ticketClaims(), SECRET, 'HS384'), env, 'session-relay')
    ).toBeUndefined();
    expect(await verifyTicket(await grant(), env, 'session-relay')).toBeUndefined();
    const token = await sign(ticketClaims());
    expect(await verifyTicket(token, env, 'session-presence')).toBeUndefined();
    expect(await authorize(request(token), env)).toBeInstanceOf(Response);
  });

  it('allows reauthentication to change only its timestamps', async () => {
    const ticket = await verified(await sign(ticketClaims()));
    expect(sameTicket(ticket, { ...ticket, iat: ticket.iat + 1, exp: ticket.exp + 1 })).toBe(true);
    for (const change of [
      { version: 2 },
      { aud: 'session-presence' as const },
      { env: 'production' },
      { tenant: { type: 'organization' as const, id: ORG } },
      { sessionID: 'ses_other' },
      { runnerInstanceID: 'runner_other' },
      { userID: 'usr-other' },
      { role: 'controller' as const },
      { sid: '22222222-2222-4222-8222-222222222222' },
    ]) {
      expect(sameTicket(ticket, { ...ticket, ...change } as LiveTicket)).toBe(false);
    }
  });

  it('classifies legacy renewal dependency outages as retryable and identity changes as definitive', async () => {
    const expected = await verified(await sign(ticketClaims()));
    const renewed = await sign(ticketClaims({ exp: nowSeconds() + 120 }));
    const outage: Env = {
      ...env,
      SESSION_SYNC_LOCAL_SECRET_BINDINGS: 'true',
      SESSION_SYNC_SECRET: {
        get: async () => {
          throw new Error('synthetic signing-key outage');
        },
      },
    };
    expect(await verifyLiveTicket(renewed, outage, expected)).toEqual({
      ok: false,
      retryable: true,
    });
    expect(await verifyLiveTicket(renewed, env, expected)).toEqual({
      ok: true,
      ticket: expect.objectContaining({ userID: USER, sessionID: SESSION, role: 'viewer' }),
    });
    expect(
      await verifyLiveTicket(await sign(ticketClaims({ role: 'controller' })), env, expected)
    ).toEqual({ ok: false, retryable: false });
    expect(await verifyLiveTicket(renewed, { ...env, ENVIRONMENT: undefined }, expected)).toEqual({
      ok: false,
      retryable: false,
    });
  });
});

it('honors signed socket grants', async () => {
  const exchangeOnly: Env = {
    ...env,
  };
  const bearer = await grant();
  const minted = await mintTicket(
    request(bearer),
    exchangeOnly,
    principal,
    'session-relay',
    'viewer',
    SESSION
  );
  expect(await verifyTicket(minted.ticket, exchangeOnly, 'session-relay')).toMatchObject({
    sessionID: SESSION,
    role: 'viewer',
  });
});

describe('legacy socket ticket authorization', () => {
  it.each([
    ['relay', `/v1/sessions/${SESSION}/live`, { aud: 'session-relay' }],
    ['presence', '/v1/presence', { aud: 'session-presence', sessionID: undefined }],
    [
      'notifications',
      '/v1/notifications',
      { aud: NOTIFICATION_SOCKET_CONTRACT.audience, sessionID: undefined },
    ],
  ] as const)(
    'rejects a rate-limited legacy ticket on the %s socket',
    async (_name, path, overrides) => {
      const token = await sign(ticketClaims(overrides));
      const limit = vi.fn(async () => ({ success: false }));
      const limiter = { limit } as unknown as Env['USER_REQUEST_LIMITER'];
      const response = await app.request(
        path,
        { headers: { upgrade: 'websocket', authorization: `Bearer ${token}` } },
        {
          ...env,
          USER_REQUEST_LIMITER: limiter,
        }
      );
      expect(response.status).toBe(429);
      expect(response.headers.get('Retry-After')).toBe('60');
      expect(await response.json()).toMatchObject({ error: { code: 'rate_limited' } });
      expect(limit).toHaveBeenCalledExactlyOnceWith({ key: USER });
    }
  );

  it('invokes options.authorize on legacy tickets and rejects unauthorized sessions while admitting authorized ones', async () => {
    const token = await sign(ticketClaims());
    const upgradeRequest = new Request(`https://session-sync.test/v1/sessions/${SESSION}/live`, {
      headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
    });
    const limit = vi.fn(async () => ({ success: true }));
    const limitedEnv: Env = {
      ...env,
      USER_REQUEST_LIMITER: { limit } as unknown as Env['USER_REQUEST_LIMITER'],
    };
    const deny = vi.fn(async () =>
      Response.json(
        { error: { code: 'session_deleted', message: 'The session was deleted from the cloud' } },
        { status: 410 }
      )
    );
    const denied = await authorizeSocketTicket(upgradeRequest, limitedEnv, {
      audience: 'session-relay',
      invalidMessage: 'A valid session ticket is required',
      scope: () => ({ role: 'viewer', sessionID: SESSION }),
      legacySessionID: SESSION,
      authorize: deny,
    });
    expect(denied).toBeInstanceOf(Response);
    if (!(denied instanceof Response)) throw new Error('Expected a denial response');
    expect(denied.status).toBe(410);
    expect(await denied.json()).toMatchObject({ error: { code: 'session_deleted' } });
    expect(limit).toHaveBeenCalledExactlyOnceWith({ key: USER });
    expect(deny).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userID: USER, sessionID: SESSION, role: 'viewer' })
    );

    const admit = vi.fn(async () => undefined);
    const admitted = await authorizeSocketTicket(upgradeRequest, limitedEnv, {
      audience: 'session-relay',
      invalidMessage: 'A valid session ticket is required',
      scope: () => ({ role: 'viewer', sessionID: SESSION }),
      legacySessionID: SESSION,
      authorize: admit,
    });
    expect(admitted).not.toBeInstanceOf(Response);
    if (admitted instanceof Response) throw new Error('Expected an authorized ticket');
    expect(admitted.ticket).toMatchObject({ userID: USER, sessionID: SESSION, role: 'viewer' });
    expect(admitted.request).toBe(upgradeRequest);
    expect(admit).toHaveBeenCalledOnce();
  });

  it('checks legacySessionID before rate limiting and rate limits before options.authorize', async () => {
    const token = await sign(ticketClaims());
    const upgradeRequest = new Request(`https://session-sync.test/v1/sessions/${SESSION}/live`, {
      headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
    });
    const limit = vi.fn(async () => ({ success: false }));
    const authorizeSpy = vi.fn(async () => undefined);
    const limitedEnv: Env = {
      ...env,
      USER_REQUEST_LIMITER: { limit } as unknown as Env['USER_REQUEST_LIMITER'],
    };

    const wrongSession = await authorizeSocketTicket(upgradeRequest, limitedEnv, {
      audience: 'session-relay',
      invalidMessage: 'A valid session ticket is required',
      scope: () => ({ role: 'viewer', sessionID: SESSION }),
      legacySessionID: 'ses_other_session',
      authorize: authorizeSpy,
    });
    expect(wrongSession).toBeInstanceOf(Response);
    if (!(wrongSession instanceof Response)) throw new Error('Expected invalid_ticket response');
    expect(wrongSession.status).toBe(401);
    expect(limit).not.toHaveBeenCalled();
    expect(authorizeSpy).not.toHaveBeenCalled();

    const rateLimited = await authorizeSocketTicket(upgradeRequest, limitedEnv, {
      audience: 'session-relay',
      invalidMessage: 'A valid session ticket is required',
      scope: () => ({ role: 'viewer', sessionID: SESSION }),
      legacySessionID: SESSION,
      authorize: authorizeSpy,
    });
    expect(rateLimited).toBeInstanceOf(Response);
    if (!(rateLimited instanceof Response)) throw new Error('Expected rate_limited response');
    expect(rateLimited.status).toBe(429);
    expect(limit).toHaveBeenCalledExactlyOnceWith({ key: USER });
    expect(authorizeSpy).not.toHaveBeenCalled();
  });
});

describe('UTS one-use live tickets', () => {
  const SID = '11111111-1111-4111-8111-111111111111';
  const OPAQUE = 'A'.repeat(43);

  const utsEnv: Env = {
    ...env,
  };

  function redeemer(status: string, redemption?: Record<string, unknown>) {
    return {
      redeem: vi.fn(async () => (redemption === undefined ? { status } : { status, redemption })),
    };
  }

  function redeemed(resource: string, overrides: Record<string, unknown> = {}) {
    return {
      sub: USER,
      sid: SID,
      client_id: 'kilo-cli',
      purpose: 'stream',
      audience: SESSION_SYNC_LIVE_AUDIENCE,
      resource,
      ...overrides,
    };
  }

  async function socketResource(name: 'relay' | 'presence' | 'notifications') {
    if (name === 'relay') return sessionSyncRelayResource('viewer', SESSION);
    if (name === 'presence') return sessionSyncPresenceResource('viewer');
    return SESSION_SYNC_NOTIFICATION_RESOURCE;
  }

  it('recognises only a 32-byte opaque credential as a UTS ticket', () => {
    expect(isUtsTicket(OPAQUE)).toBe(true);
    expect(isUtsTicket(`${OPAQUE}A`)).toBe(false);
    expect(isUtsTicket('a.b.c')).toBe(false);
    expect(isUtsTicket(`kilo_pat_${'A'.repeat(49)}`)).toBe(false);
  });

  it('binds a relay redemption to the exact session, role and device grant', async () => {
    const resource = await sessionSyncRelayResource('runner', SESSION);
    const binding = redeemer('redeemed', redeemed(resource));
    const ticket = await redeemLiveTicket(
      { ...utsEnv, UTS_TICKETS: binding },
      OPAQUE,
      'session-relay',
      'runner',
      SESSION
    );
    if (!ticket.ok) throw new Error('expected a redeemed ticket');
    expect(ticket.ticket).toMatchObject({
      aud: 'session-relay',
      sessionID: SESSION,
      userID: USER,
      role: 'runner',
      sid: SID,
      tenant: principal.tenant,
    });
    expect(ticket.ticket.exp - ticket.ticket.iat).toBe(120);
    expect(binding.redeem).toHaveBeenCalledWith(
      OPAQUE,
      SESSION_SYNC_LIVE_AUDIENCE,
      'stream',
      resource,
      true
    );
  });

  it('passes the minted STS caller token to UTS in production', async () => {
    const resource = await sessionSyncRelayResource('viewer', SESSION);
    const binding = redeemer('redeemed', redeemed(resource));
    const mintTokens = vi.fn(async (request: MintRequest) => ({
      status: 'ok' as const,
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: 'minted.redeem.token',
        jti: 'jti-redeem',
        expiresAt: nowSeconds() + 300,
      })),
    }));
    const ticket = await redeemLiveTicket(
      {
        ...utsEnv,
        ENVIRONMENT: 'production',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS: Object.assign(stsBinding({ SESSION_SYNC_SECRET: SECRET, NEXTAUTH_SECRET: SECRET }), {
          mintTokens,
        }),
        UTS_TICKETS: binding,
      },
      OPAQUE,
      'session-relay',
      'viewer',
      SESSION
    );
    expect(ticket.ok).toBe(true);
    expect(mintTokens).toHaveBeenCalledWith(
      { tokens: [{ audience: 'uts', scope: 'uts:tickets.redeem' }] },
      expect.any(String)
    );
    expect(binding.redeem).toHaveBeenCalledWith(
      OPAQUE,
      SESSION_SYNC_LIVE_AUDIENCE,
      'stream',
      resource,
      true,
      'minted.redeem.token'
    );
  });

  it('does not redeem without the STS caller token when STS cannot mint it', async () => {
    const resource = await sessionSyncRelayResource('viewer', SESSION);
    const binding = redeemer('redeemed', redeemed(resource));
    const result = await redeemLiveTicket(
      {
        ...utsEnv,
        ENVIRONMENT: 'production',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS: Object.assign(stsBinding({ SESSION_SYNC_SECRET: SECRET, NEXTAUTH_SECRET: SECRET }), {
          mintTokens: async () => ({ status: 'unavailable' as const, retryAfterSeconds: 1 }),
        }),
        UTS_TICKETS: binding,
      },
      OPAQUE,
      'session-relay',
      'viewer',
      SESSION
    );
    expect(result).toEqual({ ok: false, retryable: true });
    expect(binding.redeem).not.toHaveBeenCalled();
  });

  it('preserves the organization tenant and the presence marker', async () => {
    const binding = redeemer('redeemed', redeemed('presence:viewer', { org: ORG }));
    const ticket = await redeemLiveTicket(
      { ...utsEnv, UTS_TICKETS: binding },
      OPAQUE,
      'session-presence',
      'viewer'
    );
    if (!ticket.ok) throw new Error('expected a redeemed ticket');
    expect(ticket.ticket).toMatchObject({
      aud: 'session-presence',
      tenant: { type: 'organization', id: ORG },
      role: 'viewer',
      sid: SID,
    });
    expect(ticket.ticket).not.toHaveProperty('sessionID');
    expect(binding.redeem).toHaveBeenCalledWith(
      OPAQUE,
      SESSION_SYNC_LIVE_AUDIENCE,
      'stream',
      'presence:viewer',
      true
    );
  });

  it.each([
    ['another audience', { audience: 'session-sync' }],
    ['another purpose', { purpose: 'download' }],
    ['another session', { resource: 'relay:viewer:other' }],
    ['another role', { resource: 'relay:runner:other' }],
    ['a missing resource', { resource: undefined }],
  ])('refuses a redemption for %s', async (_name, overrides) => {
    const resource = await sessionSyncRelayResource('viewer', SESSION);
    const result = await redeemLiveTicket(
      { ...utsEnv, UTS_TICKETS: redeemer('redeemed', redeemed(resource, overrides)) },
      OPAQUE,
      'session-relay',
      'viewer',
      SESSION
    );
    expect(result).toEqual({ ok: false, retryable: false });
  });

  it.each([
    ['/v1/sessions/ses_ticket_security/live?role=viewer', 'relay'],
    ['/v1/presence?role=viewer', 'presence:viewer'],
    ['/v1/notifications', 'notifications:viewer'],
  ])(
    'requires an upgrade before redeeming on %s and observes acceptance modes',
    async (path, target) => {
      const binding = redeemer('invalid_ticket');
      const headers = { authorization: `Bearer ${OPAQUE}` };
      const request = (upgrade: boolean, overrides: Partial<Env> = {}) =>
        app.request(
          path,
          { headers: upgrade ? { ...headers, upgrade: 'websocket' } : headers },
          {
            ...utsEnv,
            UTS_TICKETS: binding,
            ...overrides,
          }
        );
      expect((await request(false)).status).toBe(426);
      expect((await request(true)).status).toBe(401);
      expect(binding.redeem).toHaveBeenCalledExactlyOnceWith(
        OPAQUE,
        SESSION_SYNC_LIVE_AUDIENCE,
        'stream',
        target === 'relay' ? await sessionSyncRelayResource('viewer', SESSION) : target,
        true
      );
    }
  );

  it('refuses opaque renewal before RPC when disabled or on a legacy socket', async () => {
    const legacy = await verified(await sign(ticketClaims()));
    const binding = redeemer(
      'redeemed',
      redeemed(await sessionSyncRelayResource('viewer', SESSION))
    );
    const configured = { ...utsEnv, UTS_TICKETS: binding };
    const expected = { ...legacy, sid: SID };
    expect(await verifyLiveTicket(OPAQUE, configured, legacy)).toEqual({
      ok: false,
      retryable: false,
    });
    expect(await verifyLiveTicket(OPAQUE, utsEnv, expected)).toEqual({
      ok: false,
      retryable: false,
    });
    expect(binding.redeem).not.toHaveBeenCalled();
  });

  it('does not authorize the account when renewal redemption fails', async () => {
    const legacy = await verified(await sign(ticketClaims()));
    const expected = { ...legacy, sid: SID };
    const authorizeSpy = vi.spyOn(auth, 'authorizeUtsAccount').mockResolvedValue(undefined);
    expect(
      await verifyLiveTicket(
        OPAQUE,
        { ...utsEnv, UTS_TICKETS: redeemer('invalid_ticket') },
        expected
      )
    ).toEqual({ ok: false, retryable: false });

    const resource = await sessionSyncRelayResource('viewer', SESSION);
    expect(
      await verifyLiveTicket(
        OPAQUE,
        {
          ...utsEnv,
          UTS_TICKETS: redeemer('redeemed', redeemed(resource, { sid: crypto.randomUUID() })),
        },
        expected
      )
    ).toEqual({ ok: false, retryable: false });

    expect(authorizeSpy).not.toHaveBeenCalled();
  });

  it('refuses renewal without redeeming or authorizing when preconditions fail', async () => {
    const legacy = await verified(await sign(ticketClaims()));
    const expected = { ...legacy, sid: SID };
    const resource = await sessionSyncRelayResource('viewer', SESSION);
    const binding = redeemer('redeemed', redeemed(resource));
    const configured = { ...utsEnv, UTS_TICKETS: binding };
    const authorizeSpy = vi.spyOn(auth, 'authorizeUtsAccount').mockResolvedValue(undefined);

    expect(await verifyLiveTicket(OPAQUE, configured, legacy)).toEqual({
      ok: false,
      retryable: false,
    });
    expect(
      await verifyLiveTicket(OPAQUE, { ...configured, ENVIRONMENT: undefined }, expected)
    ).toEqual({ ok: false, retryable: false });
    expect(await verifyLiveTicket(await sign(ticketClaims()), configured, expected)).toEqual({
      ok: false,
      retryable: false,
    });
    expect(await verifyLiveTicket(OPAQUE, { ...utsEnv, UTS_TICKETS: undefined }, expected)).toEqual(
      { ok: false, retryable: false }
    );

    expect(binding.redeem).not.toHaveBeenCalled();
    expect(authorizeSpy).not.toHaveBeenCalled();
  });

  it('refuses renewal when the account check denies or the principal changes', async () => {
    const legacy = await verified(await sign(ticketClaims()));
    const expected = { ...legacy, sid: SID };
    const resource = await sessionSyncRelayResource('viewer', SESSION);
    const authorizeSpy = vi
      .spyOn(auth, 'authorizeUtsAccount')
      .mockResolvedValue(Response.json({ error: { code: 'sso_required' } }, { status: 403 }));
    expect(
      await verifyLiveTicket(
        OPAQUE,
        { ...utsEnv, UTS_TICKETS: redeemer('redeemed', redeemed(resource)) },
        expected
      )
    ).toEqual({ ok: false, retryable: false });

    authorizeSpy.mockResolvedValue(undefined);
    expect(
      await verifyLiveTicket(
        OPAQUE,
        { ...utsEnv, UTS_TICKETS: redeemer('redeemed', redeemed(resource, { org: ORG })) },
        expected
      )
    ).toEqual({ ok: false, retryable: false });
  });

  it('classifies transient renewal failures as retryable while keeping denials definitive', async () => {
    const legacy = await verified(await sign(ticketClaims()));
    const expected = { ...legacy, sid: SID };
    const resource = await sessionSyncRelayResource('viewer', SESSION);
    const unavailable = { redeem: vi.fn(async () => ({ status: 'unavailable' })) };
    expect(
      await verifyLiveTicket(OPAQUE, { ...utsEnv, UTS_TICKETS: unavailable }, expected)
    ).toEqual({ ok: false, retryable: true });
    const crashed = {
      redeem: vi.fn(async () => {
        throw new Error('synthetic ticket service failure');
      }),
    };
    expect(await verifyLiveTicket(OPAQUE, { ...utsEnv, UTS_TICKETS: crashed }, expected)).toEqual({
      ok: false,
      retryable: true,
    });
    const redeemedTicket = redeemed(resource);
    for (const status of [502, 503, 429]) {
      const authorizeSpy = vi
        .spyOn(auth, 'authorizeUtsAccount')
        .mockResolvedValue(Response.json({ error: { code: 'auth_unavailable' } }, { status }));
      expect(
        await verifyLiveTicket(
          OPAQUE,
          { ...utsEnv, UTS_TICKETS: redeemer('redeemed', redeemedTicket) },
          expected
        )
      ).toEqual({ ok: false, retryable: true });
      authorizeSpy.mockRestore();
    }
    const deniedSpy = vi
      .spyOn(auth, 'authorizeUtsAccount')
      .mockResolvedValue(Response.json({ error: { code: 'account_denied' } }, { status: 403 }));
    expect(
      await verifyLiveTicket(
        OPAQUE,
        { ...utsEnv, UTS_TICKETS: redeemer('redeemed', redeemedTicket) },
        expected
      )
    ).toEqual({ ok: false, retryable: false });
    deniedSpy.mockRestore();
  });

  it('redeems renewal only for the already connected role, and refuses a different device', async () => {
    const legacy = await verified(await sign(ticketClaims()));
    const resource = await sessionSyncRelayResource('viewer', SESSION);
    const authorizeSpy = vi.spyOn(auth, 'authorizeUtsAccount').mockResolvedValue(undefined);
    const binding = redeemer('redeemed', redeemed(resource, { sid: crypto.randomUUID() }));
    expect(
      await verifyLiveTicket(OPAQUE, { ...utsEnv, UTS_TICKETS: binding }, { ...legacy, sid: SID })
    ).toEqual({ ok: false, retryable: false });
    expect(binding.redeem).toHaveBeenCalledExactlyOnceWith(
      OPAQUE,
      SESSION_SYNC_LIVE_AUDIENCE,
      'stream',
      resource,
      true
    );
    expect(authorizeSpy).not.toHaveBeenCalled();
  });

  it('cannot substitute a direct UTS access token for a legacy mint grant', async () => {
    const { feed, mint } = await createUtsFixture();
    const access = await mint({
      aud: 'session-sync',
      scope: 'session-sync:grants.exchange',
      sub: USER,
      sid: SID,
    });
    const sts = stsBinding({ SESSION_SYNC_SECRET: SECRET, NEXTAUTH_SECRET: SECRET });
    const getBundle = vi.spyOn(sts, 'getBundle');
    await expect(
      mintTicket(
        request(access),
        { ...utsEnv, UTS_FEED: feed, STS: sts },
        principal,
        'session-relay',
        'viewer',
        SESSION
      )
    ).rejects.toMatchObject({ status: 401, code: 'invalid_grant' });
    expect(getBundle).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'unavailable', retryable: true },
    { status: 'invalid_ticket', retryable: false },
    { status: 'failed', retryable: false },
    { status: 'refused', retryable: false },
  ])('classifies $status with retryable=$retryable', async ({ status, retryable }) => {
    expect(
      await redeemLiveTicket(
        { ...utsEnv, UTS_TICKETS: redeemer(status) },
        OPAQUE,
        'session-relay',
        'viewer',
        SESSION
      )
    ).toEqual({ ok: false, retryable });
  });

  it.each([
    ['relay', `/v1/sessions/${SESSION}/live?role=viewer`],
    ['presence', '/v1/presence?role=viewer'],
    ['notifications', '/v1/notifications'],
  ] as const)('rejects a rate-limited redeemed ticket on the %s socket', async (name, path) => {
    const authorizeSpy = vi.spyOn(auth, 'authorizeUtsAccount').mockResolvedValue(undefined);
    const limiter = {
      limit: vi.fn(async () => ({ success: false })),
    } as unknown as Env['USER_REQUEST_LIMITER'];
    const response = await app.request(
      path,
      { headers: { upgrade: 'websocket', authorization: `Bearer ${OPAQUE}` } },
      {
        ...utsEnv,
        UTS_TICKETS: redeemer('redeemed', redeemed(await socketResource(name))),
        USER_REQUEST_LIMITER: limiter,
      }
    );
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: { code: 'rate_limited' } });
    expect(authorizeSpy).toHaveBeenCalledOnce();
    expect(authorizeSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userID: USER })
    );
  });

  it.each([
    ['relay', `/v1/sessions/${SESSION}/live?role=viewer`],
    ['presence', '/v1/presence?role=viewer'],
    ['notifications', '/v1/notifications'],
  ] as const)('rejects an account-denied redeemed ticket on the %s socket', async (name, path) => {
    const limiter = {
      limit: vi.fn(async () => ({ success: true })),
    } as unknown as Env['USER_REQUEST_LIMITER'];
    const authorizeSpy = vi
      .spyOn(auth, 'authorizeUtsAccount')
      .mockResolvedValue(
        Response.json(
          { error: { code: 'account_denied', message: 'Account denied' } },
          { status: 403 }
        )
      );
    const response = await app.request(
      path,
      { headers: { upgrade: 'websocket', authorization: `Bearer ${OPAQUE}` } },
      {
        ...utsEnv,
        UTS_TICKETS: redeemer('redeemed', redeemed(await socketResource(name))),
        USER_REQUEST_LIMITER: limiter,
      }
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'account_denied' } });
    expect(authorizeSpy).toHaveBeenCalledOnce();
    expect(authorizeSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userID: USER })
    );
  });

  function socketUpgradeRequest() {
    return new Request(`https://session-sync.test/v1/sessions/${SESSION}/live`, {
      headers: { upgrade: 'websocket', authorization: `Bearer ${OPAQUE}` },
    });
  }

  async function relayLimiterEnv(limit: () => Promise<unknown>): Promise<Env> {
    return {
      ...utsEnv,
      UTS_TICKETS: redeemer('redeemed', redeemed(await socketResource('relay'))),
      USER_REQUEST_LIMITER: { limit } as unknown as Env['USER_REQUEST_LIMITER'],
    };
  }

  function relayAuthOptions(authorize?: () => Promise<Response | undefined>) {
    return {
      audience: 'session-relay' as const,
      invalidMessage: 'A valid session ticket is required',
      scope: () => ({ role: 'viewer' as const, sessionID: SESSION }),
      ...(authorize ? { authorize } : {}),
    };
  }

  it('starts post-redemption checks together and forwards only after all allow', async () => {
    const limiterResult = deferred<{ success: boolean }>();
    const accountResult = deferred<Response | undefined>();
    const routeResult = deferred<Response | undefined>();
    const limit = vi.fn(() => limiterResult.promise);
    const authorizeSpy = vi
      .spyOn(auth, 'authorizeUtsAccount')
      .mockReturnValue(accountResult.promise);
    const authorizeRoute = vi.fn(() => routeResult.promise);
    const req = socketUpgradeRequest();
    let settled = false;
    const pending = authorizeSocketTicket(
      req,
      await relayLimiterEnv(limit),
      relayAuthOptions(authorizeRoute)
    );
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await flushUntil(() => authorizeRoute.mock.calls.length === 1);
    expect(limit).toHaveBeenCalledExactlyOnceWith({ key: USER });
    expect(authorizeSpy).toHaveBeenCalledOnce();
    expect(authorizeSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userID: USER })
    );
    expect(authorizeRoute).toHaveBeenCalledOnce();
    expect(authorizeRoute).toHaveBeenCalledWith(
      expect.objectContaining({ userID: USER, sessionID: SESSION, role: 'viewer', sid: SID })
    );
    expect(settled).toBe(false);

    limiterResult.resolve({ success: true });
    accountResult.resolve(undefined);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    routeResult.resolve(undefined);

    const result = await pending;
    expect(result).not.toBeInstanceOf(Response);
    if (result instanceof Response) throw new Error('Expected an authorized ticket');
    expect(result.ticket).toMatchObject({
      userID: USER,
      sessionID: SESSION,
      role: 'viewer',
      sid: SID,
    });
    expect(result.request).not.toBe(req);
    expect(result.request.headers.get('authorization')).not.toBe(`Bearer ${OPAQUE}`);
  });

  it('returns an earlier denial promptly while later checks are pending or reject', async () => {
    const limiterResult = deferred<{ success: boolean }>();
    const accountResult = deferred<Response | undefined>();
    const routeResult = deferred<Response | undefined>();
    const limit = vi.fn(() => limiterResult.promise);
    vi.spyOn(auth, 'authorizeUtsAccount').mockReturnValue(accountResult.promise);
    const authorizeRoute = vi.fn(() => routeResult.promise);
    const pending = authorizeSocketTicket(
      socketUpgradeRequest(),
      await relayLimiterEnv(limit),
      relayAuthOptions(authorizeRoute)
    );
    await flushUntil(() => authorizeRoute.mock.calls.length === 1);

    routeResult.reject(new Error('later route failure'));
    limiterResult.resolve({ success: false });
    const denied = await pending;
    expect(denied).toBeInstanceOf(Response);
    if (!(denied instanceof Response)) throw new Error('Expected a denial response');
    expect(denied.status).toBe(429);
    expect(await denied.json()).toMatchObject({ error: { code: 'rate_limited' } });
    accountResult.resolve(undefined);
  });

  it('prefers an account denial over a later route failure', async () => {
    const routeResult = deferred<Response | undefined>();
    const accountResult = deferred<Response | undefined>();
    const authorizeSpy = vi
      .spyOn(auth, 'authorizeUtsAccount')
      .mockReturnValue(accountResult.promise);
    const authorizeRoute = vi.fn(() => routeResult.promise);
    const pending = authorizeSocketTicket(
      socketUpgradeRequest(),
      await relayLimiterEnv(async () => ({ success: true })),
      relayAuthOptions(authorizeRoute)
    );
    await flushUntil(() => authorizeRoute.mock.calls.length === 1);
    expect(authorizeSpy).toHaveBeenCalledOnce();

    routeResult.reject(new Error('later route failure'));
    accountResult.resolve(
      Response.json(
        { error: { code: 'account_denied', message: 'Account denied' } },
        { status: 403 }
      )
    );
    const denied = await pending;
    expect(denied).toBeInstanceOf(Response);
    if (!(denied instanceof Response)) throw new Error('Expected a denial response');
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: 'account_denied' } });
  });

  it('evaluates exceptions in check order after all checks have started', async () => {
    const limiterResult = deferred<{ success: boolean }>();
    const accountResult = deferred<Response | undefined>();
    const routeResult = deferred<Response | undefined>();
    const accountError = new Error('account check failure');
    const routeError = new Error('route check failure');
    const limit = vi.fn(() => limiterResult.promise);
    const authorizeSpy = vi
      .spyOn(auth, 'authorizeUtsAccount')
      .mockReturnValue(accountResult.promise);
    const authorizeRoute = vi.fn(() => routeResult.promise);
    const pending = authorizeSocketTicket(
      socketUpgradeRequest(),
      await relayLimiterEnv(limit),
      relayAuthOptions(authorizeRoute)
    );
    await flushUntil(() => authorizeRoute.mock.calls.length === 1);
    expect(limit).toHaveBeenCalledOnce();
    expect(authorizeSpy).toHaveBeenCalledOnce();

    routeResult.reject(routeError);
    accountResult.reject(accountError);
    limiterResult.resolve({ success: true });
    await expect(pending).rejects.toBe(accountError);
  });

  it('does not let a synchronous route throw mask an earlier denial', async () => {
    const limiterResult = deferred<{ success: boolean }>();
    const syncError = new Error('synchronous route failure');
    const authorizeSpy = vi.spyOn(auth, 'authorizeUtsAccount').mockResolvedValue(undefined);
    const authorizeRoute = vi.fn(() => {
      throw syncError;
    });
    const pending = authorizeSocketTicket(
      socketUpgradeRequest(),
      await relayLimiterEnv(() => limiterResult.promise),
      relayAuthOptions(authorizeRoute)
    );
    await flushUntil(() => authorizeRoute.mock.calls.length === 1);
    expect(authorizeSpy).toHaveBeenCalledOnce();

    limiterResult.resolve({ success: false });
    const denied = await pending;
    expect(denied).toBeInstanceOf(Response);
    if (!(denied instanceof Response)) throw new Error('Expected a denial response');
    expect(denied.status).toBe(429);
  });

  it('surfaces a synchronous route throw when all earlier checks allow', async () => {
    const syncError = new Error('synchronous route failure');
    vi.spyOn(auth, 'authorizeUtsAccount').mockResolvedValue(undefined);
    const authorizeRoute = vi.fn(() => {
      throw syncError;
    });
    const pending = authorizeSocketTicket(
      socketUpgradeRequest(),
      await relayLimiterEnv(async () => ({ success: true })),
      relayAuthOptions(authorizeRoute)
    );
    await expect(pending).rejects.toBe(syncError);
    expect(authorizeRoute).toHaveBeenCalledOnce();
  });

  it.each([
    ['presence', 'session-presence', 'presence'],
    ['notifications', NOTIFICATION_SOCKET_CONTRACT.audience, 'notifications'],
  ] as const)(
    'authorizes a %s socket without a route authorization callback',
    async (_name, audience, resourceName) => {
      const limit = vi.fn(async () => ({ success: true }));
      const authorizeSpy = vi.spyOn(auth, 'authorizeUtsAccount').mockResolvedValue(undefined);
      const result = await authorizeSocketTicket(
        socketUpgradeRequest(),
        {
          ...utsEnv,
          UTS_TICKETS: redeemer('redeemed', redeemed(await socketResource(resourceName))),
          USER_REQUEST_LIMITER: { limit } as unknown as Env['USER_REQUEST_LIMITER'],
        },
        {
          audience,
          invalidMessage: 'A valid ticket is required',
          scope: () => ({ role: 'viewer' }),
        }
      );
      expect(result).not.toBeInstanceOf(Response);
      if (result instanceof Response) throw new Error('Expected an authorized ticket');
      expect(result.ticket).toMatchObject({
        userID: USER,
        role: 'viewer',
        aud: audience,
        sid: SID,
      });
      expect(limit).toHaveBeenCalledExactlyOnceWith({ key: USER });
      expect(authorizeSpy).toHaveBeenCalledOnce();
    }
  );

  it('does not start post-redemption checks when scope or redemption fails', async () => {
    const limit = vi.fn(async () => ({ success: true }));
    const authorizeSpy = vi.spyOn(auth, 'authorizeUtsAccount').mockResolvedValue(undefined);
    const authorizeRoute = vi.fn(async () => undefined);
    const invalidScope = await authorizeSocketTicket(
      socketUpgradeRequest(),
      await relayLimiterEnv(limit),
      {
        ...relayAuthOptions(authorizeRoute),
        scope: () => Response.json({ error: { code: 'invalid_request' } }, { status: 400 }),
      }
    );
    expect(invalidScope).toBeInstanceOf(Response);
    if (!(invalidScope instanceof Response)) throw new Error('Expected a scope denial');
    expect(invalidScope.status).toBe(400);
    expect(limit).not.toHaveBeenCalled();
    expect(authorizeSpy).not.toHaveBeenCalled();
    expect(authorizeRoute).not.toHaveBeenCalled();

    const invalidTicket = await authorizeSocketTicket(
      socketUpgradeRequest(),
      {
        ...utsEnv,
        UTS_TICKETS: redeemer('invalid_ticket'),
        USER_REQUEST_LIMITER: { limit } as unknown as Env['USER_REQUEST_LIMITER'],
      },
      relayAuthOptions(authorizeRoute)
    );
    expect(invalidTicket).toBeInstanceOf(Response);
    if (!(invalidTicket instanceof Response)) throw new Error('Expected an invalid ticket');
    expect(invalidTicket.status).toBe(401);
    expect(limit).not.toHaveBeenCalled();
    expect(authorizeSpy).not.toHaveBeenCalled();
    expect(authorizeRoute).not.toHaveBeenCalled();
  });

  it('never accepts a signed socket handoff on the public upgrade or on renewal', async () => {
    const legacy = await verified(await sign(ticketClaims()));
    const identity = { ...legacy, sid: SID };
    const req = new Request(`https://session-sync.test/v1/sessions/${SESSION}/live?role=viewer`, {
      headers: { upgrade: 'websocket' },
    });
    const forwarded = await forwardLiveTicket(req, utsEnv, identity);
    const token = forwarded.headers.get('authorization')?.replace(/^Bearer /, '');
    if (!token) throw new Error('Missing internal handoff');
    expect((await app.fetch(forwarded, utsEnv)).status).toBe(401);
    expect(await verifyTicket(token, utsEnv, 'session-relay', undefined, 'upgrade')).toEqual(
      identity
    );
    expect(
      await verifyTicket(await sign(ticketClaims({ sid: SID })), utsEnv, 'session-relay')
    ).toBeUndefined();
    expect(await verifyLiveTicket(token, utsEnv, identity)).toEqual({
      ok: false,
      retryable: false,
    });
    const expiresAt = nowSeconds() + 30;
    const command = await issueCommandTicket(
      utsEnv,
      { principal, expiresAt },
      'session-relay',
      SESSION
    );
    expect(
      await verifyTicket(command, utsEnv, 'session-relay', undefined, 'command')
    ).toMatchObject({ role: 'controller', exp: expiresAt });
    expect(
      await verifyTicket(command, utsEnv, 'session-relay', undefined, 'upgrade')
    ).toBeUndefined();
  });

  it.each([
    ['relay', `/v1/sessions/${SESSION}/live?role=viewer`],
    ['presence', '/v1/presence?role=viewer'],
    ['notifications', '/v1/notifications'],
  ] as const)(
    'rate-limits %s socket upgrades by client IP before redeeming a UTS ticket',
    async (_name, path) => {
      const ipLimit = vi.fn(async () => ({ success: false }));
      const redeem = vi.fn(async () => {
        throw new Error('UTS_TICKETS.redeem must not be called when IP rate-limited');
      });
      const response = await app.request(
        path,
        {
          headers: {
            upgrade: 'websocket',
            authorization: `Bearer ${OPAQUE}`,
            'cf-connecting-ip': '203.0.113.55',
          },
        },
        {
          ...utsEnv,
          EXCHANGE_IP_LIMITER: { limit: ipLimit } as unknown as Env['EXCHANGE_IP_LIMITER'],
          UTS_TICKETS: { redeem } as unknown as Env['UTS_TICKETS'],
        }
      );
      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({ error: { code: 'rate_limited' } });
      expect(ipLimit).toHaveBeenCalledExactlyOnceWith({ key: 'ticket:203.0.113.55' });
      expect(redeem).not.toHaveBeenCalled();
    }
  );

  it('rate-limits legacy JWT socket upgrades by client IP before verifying the signature', async () => {
    const ipLimit = vi.fn(async () => ({ success: false }));
    const token = await sign(ticketClaims());
    const response = await app.request(
      `/v1/sessions/${SESSION}/live?role=viewer`,
      {
        headers: {
          upgrade: 'websocket',
          authorization: `Bearer ${token}`,
          'cf-connecting-ip': '198.51.100.12',
        },
      },
      {
        ...env,
        EXCHANGE_IP_LIMITER: { limit: ipLimit } as unknown as Env['EXCHANGE_IP_LIMITER'],
      }
    );
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: { code: 'rate_limited' } });
    expect(ipLimit).toHaveBeenCalledExactlyOnceWith({ key: 'ticket:198.51.100.12' });
  });
});

describe('live ticket dependency failure logging', () => {
  const OPAQUE = 'B'.repeat(43);

  function structuredLogs(log: { mock: { calls: unknown[][] } }, from = 0) {
    const calls = log.mock.calls.slice(from);
    expect(calls.length).toBeGreaterThan(0);
    return calls.map(args => {
      expect(args).toHaveLength(2);
      const [message, fields] = args;
      expect(message).toBe('Session sync live ticket dependency failure');
      expect(Object.keys(fields as object).sort()).toEqual(['errorClass', 'event', 'operation']);
      expect(fields).toMatchObject({ event: 'session_sync_live_ticket_dependency_failure' });
      expect(typeof (fields as { errorClass: unknown }).errorClass).toBe('string');
      return fields as { operation: string; errorClass: string };
    });
  }

  function expectNoLeakage(log: { mock: { calls: unknown[][] } }, token: string) {
    const raw = JSON.stringify(log.mock.calls);
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain(token);
    expect(raw).not.toContain(OPAQUE);
  }

  it('logs each dependency failure once with bounded fields and no leakage', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const secretEnv = {
      ...env,
      SESSION_SYNC_LOCAL_SECRET_BINDINGS: 'true',
      SESSION_SYNC_SECRET: {
        get: async () => {
          throw new Error(`synthetic secret-store outage ${SECRET}`);
        },
      },
    };
    const token = await grant();

    let mark = log.mock.calls.length;
    await expect(
      issueCommandTicket(
        { ...env, ENVIRONMENT: undefined },
        { principal, expiresAt: nowSeconds() + 60 },
        'session-relay',
        SESSION
      )
    ).rejects.toMatchObject({ status: 503, code: 'auth_unavailable' });
    expect(structuredLogs(log, mark)).toEqual([
      expect.objectContaining({ operation: 'ticket_claims', errorClass: 'ConfigurationError' }),
    ]);
    expectNoLeakage(log, token);

    mark = log.mock.calls.length;
    await expect(
      mintTicket(
        request(token),
        { ...env, ENVIRONMENT: undefined },
        principal,
        'session-relay',
        'viewer',
        SESSION
      )
    ).rejects.toMatchObject({ status: 503, code: 'auth_unavailable' });
    expect(structuredLogs(log, mark)).toEqual([
      expect.objectContaining({ operation: 'mint_ticket', errorClass: 'ConfigurationError' }),
    ]);
    expectNoLeakage(log, token);

    const signingKey = vi
      .spyOn(auth, 'syncSigningKey')
      .mockRejectedValue(new Error(`synthetic signing-key outage ${SECRET}`));
    mark = log.mock.calls.length;
    await expect(
      mintTicket(request(token), env, principal, 'session-relay', 'viewer', SESSION)
    ).rejects.toMatchObject({ status: 503, code: 'auth_unavailable' });
    expect(structuredLogs(log, mark)).toEqual([
      expect.objectContaining({ operation: 'sign_ticket', errorClass: 'Error' }),
    ]);
    expectNoLeakage(log, token);
    signingKey.mockRestore();

    mark = log.mock.calls.length;
    await expect(
      mintTicket(request(token), secretEnv, principal, 'session-relay', 'viewer', SESSION)
    ).rejects.toMatchObject({ status: 503, code: 'auth_unavailable' });
    expect(structuredLogs(log, mark)).toEqual([
      expect.objectContaining({ operation: 'mint_ticket_verify_grant', errorClass: 'Error' }),
    ]);
    expectNoLeakage(log, token);

    const expected = await verified(await sign(ticketClaims()));
    mark = log.mock.calls.length;
    expect(await verifyLiveTicket(await sign(ticketClaims()), secretEnv, expected)).toEqual({
      ok: false,
      retryable: true,
    });
    expect(structuredLogs(log, mark)).toEqual([
      expect.objectContaining({
        operation: 'verify_live_ticket_signing_key',
        errorClass: 'Error',
      }),
    ]);
    expectNoLeakage(log, token);

    mark = log.mock.calls.length;
    const result = await redeemLiveTicket(
      {
        ...env,
        ENVIRONMENT: 'production',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS: Object.assign(stsBinding({ SESSION_SYNC_SECRET: SECRET, NEXTAUTH_SECRET: SECRET }), {
          mintTokens: async () => ({ status: 'unavailable' as const, retryAfterSeconds: 1 }),
        }),
        UTS_TICKETS: {
          redeem: vi.fn(async () => ({ status: 'unavailable' })),
        },
      },
      OPAQUE,
      'session-relay',
      'viewer',
      SESSION
    );
    expect(result).toEqual({ ok: false, retryable: true });
    expect(structuredLogs(log, mark)).toEqual([
      expect.objectContaining({ operation: 'redeem_live_ticket_feed_auth' }),
    ]);
    expectNoLeakage(log, token);
  });

  it('maps verifyTicket signing-key outages to 503 while preserving invalid-ticket refusals', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const limitedEnv: Env = {
      ...env,
      USER_REQUEST_LIMITER: {
        limit: vi.fn(async () => ({ success: true })),
      } as unknown as Env['USER_REQUEST_LIMITER'],
    };
    const signingKey = vi
      .spyOn(auth, 'syncSigningKey')
      .mockRejectedValue(new Error(`synthetic signing-key outage ${SECRET}`));
    const token = await sign(ticketClaims());
    const upgradeRequest = new Request(`https://session-sync.test/v1/sessions/${SESSION}/live`, {
      headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
    });
    const authorizeOptions = {
      audience: 'session-relay' as const,
      invalidMessage: 'A valid session ticket is required',
      scope: () => ({ role: 'viewer' as const, sessionID: SESSION }),
      legacySessionID: SESSION,
    };

    const mark = log.mock.calls.length;
    await expect(verifyTicket(token, env, 'session-relay')).rejects.toMatchObject({
      status: 503,
      code: 'auth_unavailable',
      message: 'Authentication is temporarily unavailable',
    });
    expect(structuredLogs(log, mark)).toEqual([
      expect.objectContaining({ operation: 'verify_ticket_signing_key', errorClass: 'Error' }),
    ]);
    expectNoLeakage(log, token);

    const response = await authorizeSocketTicket(upgradeRequest, limitedEnv, authorizeOptions);
    expect(response).toBeInstanceOf(Response);
    if (!(response instanceof Response)) throw new Error('Expected a 503 response');
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      error: {
        code: 'auth_unavailable',
        message: 'Authentication is temporarily unavailable',
      },
    });

    signingKey.mockRestore();
    const expiredToken = await sign(
      ticketClaims({ iat: nowSeconds() - 120, exp: nowSeconds() - 1 })
    );
    expect(await verifyTicket(expiredToken, env, 'session-relay')).toBeUndefined();
    const refused = await authorizeSocketTicket(
      new Request(upgradeRequest.url, {
        headers: { upgrade: 'websocket', authorization: `Bearer ${expiredToken}` },
      }),
      limitedEnv,
      authorizeOptions
    );
    expect(refused).toBeInstanceOf(Response);
    if (!(refused instanceof Response)) throw new Error('Expected a 401 response');
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({
      error: { code: 'invalid_ticket', message: 'A valid session ticket is required' },
    });
  });
});
