import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { authorize, verifyGrant } from '../auth';
import type { Env } from '../env';
import type { Principal } from '../protocol';
import { testEnv } from '../../test/helpers';
import { sameTicket } from './protocol';
import {
  LiveTicketError,
  mintTicket,
  redeemLiveTicket,
  verifyLiveTicket,
  verifyTicket,
  type LiveRole,
  type LiveTicket,
} from './ticket';
import { UTS_LIVE_AUDIENCE, isOpaqueUtsTicket } from './uts-ticket';

const SECRET = 'synthetic-live-ticket-signing-key-0123456789';
const USER = 'usr-ticket-owner';
const ORG = '00000000-0000-4000-8000-000000000001';
const SESSION = 'ses_ticket_security';
const principal: Principal = { userID: USER, tenant: { type: 'user', id: USER } };
const env: Env = { ...testEnv, SESSION_SYNC_SECRET: SECRET, ENVIRONMENT: 'development' };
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

async function verified(token: string): Promise<LiveTicket> {
  const claims = await verifyTicket(token, env, 'session-relay');
  if (!claims) throw new Error('Expected a valid ticket');
  return claims;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('live tickets', () => {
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
        { ...env, SESSION_SYNC_SECRET: 'weak' },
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
      { aud: 'session-presence' as const },
      { env: 'production' },
      { tenant: { type: 'organization' as const, id: ORG } },
      { sessionID: 'ses_other' },
      { userID: 'usr-other' },
      { role: 'controller' as const },
    ]) {
      expect(sameTicket(ticket, { ...ticket, ...change } as LiveTicket)).toBe(false);
    }
  });
});

describe('UTS one-use live tickets', () => {
  const SID = '11111111-1111-4111-8111-111111111111';
  const OPAQUE = 'A'.repeat(43);

  function redeemer(status: string, redemption?: Record<string, unknown>) {
    return { redeem: vi.fn(async () => ({ status, redemption })) };
  }

  function redeemed(overrides: Record<string, unknown> = {}) {
    return {
      sub: USER,
      sid: SID,
      client_id: 'kilo-cli',
      purpose: 'stream',
      audience: UTS_LIVE_AUDIENCE,
      resource: SESSION,
      ...overrides,
    };
  }

  it('recognises only a 32-byte opaque credential as a UTS ticket', () => {
    expect(isOpaqueUtsTicket(OPAQUE)).toBe(true);
    expect(isOpaqueUtsTicket(`${OPAQUE}A`)).toBe(false);
    expect(isOpaqueUtsTicket('a.b.c')).toBe(false);
    expect(isOpaqueUtsTicket(`kilo_pat_${'A'.repeat(49)}`)).toBe(false);
  });

  it('binds a relay redemption to the exact session and device grant', async () => {
    const binding = redeemer('redeemed', redeemed());
    const ticket = await redeemLiveTicket(
      { ...env, UTS_TICKETS: binding },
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
    expect(binding.redeem).toHaveBeenCalledWith(OPAQUE, UTS_LIVE_AUDIENCE, 'stream', SESSION);
  });

  it('preserves the organization tenant and the presence marker', async () => {
    const binding = redeemer('redeemed', redeemed({ org: ORG, resource: 'presence' }));
    const ticket = await redeemLiveTicket(
      { ...env, UTS_TICKETS: binding },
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
    expect(binding.redeem).toHaveBeenCalledWith(OPAQUE, UTS_LIVE_AUDIENCE, 'stream', 'presence');
  });

  it.each([
    ['another audience', { audience: 'session-sync' }],
    ['another purpose', { purpose: 'download' }],
    ['another resource', { resource: 'ses_other' }],
    ['a missing resource', { resource: undefined }],
  ])('refuses a redemption for %s', async (_name, overrides) => {
    const result = await redeemLiveTicket(
      { ...env, UTS_TICKETS: redeemer('redeemed', redeemed(overrides)) },
      OPAQUE,
      'session-relay',
      'viewer',
      SESSION
    );
    expect(result).toEqual({ ok: false, retryable: false });
  });

  it('never accepts an opaque ticket without a redeemer binding', async () => {
    expect(
      await verifyLiveTicket(OPAQUE, env, 'session-relay', undefined, {
        role: 'viewer',
        sessionID: SESSION,
      })
    ).toBeUndefined();
  });

  it('requires the expected role and session for an opaque ticket', async () => {
    expect(await verifyLiveTicket(OPAQUE, env, 'session-relay')).toBeUndefined();
    const binding = redeemer('redeemed', redeemed());
    expect(
      await verifyLiveTicket(OPAQUE, { ...env, UTS_TICKETS: binding }, 'session-relay')
    ).toBeUndefined();
  });

  it('maps an unavailable store to a retryable refusal and a used ticket to a final one', async () => {
    expect(
      await redeemLiveTicket(
        { ...env, UTS_TICKETS: redeemer('unavailable') },
        OPAQUE,
        'session-relay',
        'viewer',
        SESSION
      )
    ).toEqual({ ok: false, retryable: true });
    expect(
      await redeemLiveTicket(
        { ...env, UTS_TICKETS: redeemer('invalid_ticket') },
        OPAQUE,
        'session-relay',
        'viewer',
        SESSION
      )
    ).toEqual({ ok: false, retryable: false });
  });

  it('keeps the signed-ticket path unchanged beside UTS tickets', async () => {
    const token = await sign(ticketClaims({ sid: SID }));
    expect(await verifyLiveTicket(token, env, 'session-relay')).toMatchObject({ sid: SID });
    // A reauthorization keeps the same device grant.
    const ticket = await verified(token);
    expect(sameTicket(ticket, { ...ticket, iat: ticket.iat + 1, exp: ticket.exp + 1 })).toBe(true);
    expect(sameTicket(ticket, { ...ticket, sid: crypto.randomUUID() })).toBe(false);
  });
});
