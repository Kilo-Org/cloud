import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signConnectionTicket } from '../dos/connection-ticket';
import type { Env } from '../env';
import type { KiloJwtAuthVariables } from '../middleware/kilo-jwt-auth';
import { testSts } from '../sts-test-fixture';

const readInterruptFence = vi.hoisted(() => vi.fn());
const instanceForSelection = vi.hoisted(() => vi.fn());
const dispatchInterrupt = vi.hoisted(() => vi.fn());
const consumeInterrupt = vi.hoisted(() => vi.fn());
const mintInterrupt = vi.hoisted(() => vi.fn());

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn(() => ({})) }));
vi.mock('../services/live-roster', () => ({ readInterruptFence }));
vi.mock('../dos/TenantConnectionDO', () => ({
  getTenantConnection: () => ({ instanceForSelection, dispatchInterrupt }),
}));

import { tenantInterruptApi } from './tenant-interrupt';

const USER = 'usr_123';
const ORGANIZATION = '11111111-1111-4111-8111-111111111111';
const SID = '22222222-2222-4222-8222-222222222222';
const INSTANCE = '33333333-3333-4333-8333-333333333333';

const SECRET = 'ticket-signing-secret-for-tests';
const OBJECT_ID = 'a'.repeat(64);

const env = {
  HYPERDRIVE: { connectionString: 'postgres://test' },
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
  STS: testSts({ NEXTAUTH_SECRET: SECRET }),
  CONNECTION_TICKET_DO: {
    idFromName: () => ({ toString: () => 'a'.repeat(64) }),
    idFromString: () => ({}),
    get: () => ({ consumeInterrupt, mintInterrupt }),
  },
} as unknown as Env;

const app = new Hono<{ Bindings: Env; Variables: KiloJwtAuthVariables }>();
app.use('*', async (c, next) => {
  c.set('userBearer', 'uts');
  c.set('user_id', USER);
  c.set('utsOrganizationId', ORGANIZATION);
  c.set('utsSession', {
    sid: SID,
    issuedAt: 1,
    expiresAt: Math.floor(Date.now() / 1000) + 60,
  });
  await next();
});
app.route('/', tenantInterruptApi);

const selection = {
  organizationId: ORGANIZATION,
  sessionId: 'ses_12345678901234567890123456',
  worktreeId: null,
  connectionId: '44444444-4444-4444-8444-444444444444',
  fence: '55555555-5555-4555-8555-555555555555',
  command: 'interrupt' as const,
};

function interrupt(body: unknown = selection, requestEnv: Env = env) {
  return app.request(
    '/sessions/active/scoped/interrupt',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    requestEnv
  );
}

function mintTicket(body: unknown = selection, requestEnv: Env = env) {
  return app.request(
    '/sessions/active/scoped/interrupt-ticket',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    requestEnv
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  readInterruptFence.mockResolvedValue({ leaseExpiresAt: Date.now() + 60_000 });
  instanceForSelection.mockResolvedValue(INSTANCE);
  dispatchInterrupt.mockResolvedValue('interrupted');
  mintInterrupt.mockResolvedValue(undefined);
  consumeInterrupt.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('scoped interrupt dispatch', () => {
  it('dispatches directly with the verified grant, selection, and instance id', async () => {
    const response = await interrupt();

    expect(response.status).toBe(204);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(dispatchInterrupt).toHaveBeenCalledTimes(1);
    expect(dispatchInterrupt).toHaveBeenCalledWith({
      expiresAt: expect.any(Number),
      grant: {
        sub: USER,
        sid: SID,
        issuedAt: 1,
        expiresAt: expect.any(Number),
        organizationId: ORGANIZATION,
      },
      target: { ...selection, instanceId: INSTANCE },
    });
  });

  it('rejects a mismatched organization without reading or dispatching', async () => {
    const response = await interrupt({
      ...selection,
      organizationId: '66666666-6666-4666-8666-666666666666',
    });

    expect(response.status).toBe(403);
    expect(readInterruptFence).not.toHaveBeenCalled();
    expect(dispatchInterrupt).not.toHaveBeenCalled();
  });

  it('rejects invalid selection and malformed ticket bodies', async () => {
    expect((await interrupt({ ticket: 'not-a-ticket' })).status).toBe(400);
    expect((await interrupt({ ...selection, command: 'exit' })).status).toBe(400);
    expect(dispatchInterrupt).not.toHaveBeenCalled();
  });

  it('rejects oversized JSON bodies on both interrupt routes with 413', async () => {
    const oversized = { ...selection, padding: 'x'.repeat(3000) };
    const dispatchRes = await interrupt(oversized);
    expect(dispatchRes.status).toBe(413);
    expect(dispatchRes.headers.get('cache-control')).toBe('no-store');

    const ticketRes = await mintTicket(oversized);
    expect(ticketRes.status).toBe(413);
    expect(ticketRes.headers.get('cache-control')).toBe('no-store');

    expect(readInterruptFence).not.toHaveBeenCalled();
    expect(dispatchInterrupt).not.toHaveBeenCalled();
    expect(mintInterrupt).not.toHaveBeenCalled();
  });

  it('rejects malformed session ids and accepts legacy stored ids', async () => {
    expect((await interrupt({ ...selection, sessionId: 'bad/session' })).status).toBe(400);
    expect((await interrupt({ ...selection, sessionId: '' })).status).toBe(400);
    expect((await interrupt({ ...selection, sessionId: 'a'.repeat(256) })).status).toBe(400);
    expect((await mintTicket({ ...selection, sessionId: 'bad/session' })).status).toBe(400);
    expect(dispatchInterrupt).not.toHaveBeenCalled();

    expect((await interrupt({ ...selection, sessionId: 'legacy_session-1' })).status).toBe(204);
    expect(dispatchInterrupt).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['stale', 409],
    ['denied', 403],
    ['unconfirmed', 504],
    ['unavailable', 503],
  ] as const)('maps a %s dispatch result to %i', async (result, status) => {
    dispatchInterrupt.mockResolvedValue(result);

    const response = await interrupt();

    expect(response.status).toBe(status);
  });

  it('redeems a signed interrupt ticket', async () => {
    const secret = crypto.randomUUID();
    const ticket = {
      secret,
      expiresAt: Date.now() + 5_000,
      grant: {
        sub: USER,
        sid: SID,
        issuedAt: 1,
        expiresAt: Math.floor(Date.now() / 1000) + 60,
        organizationId: ORGANIZATION,
      },
      target: { ...selection, instanceId: INSTANCE },
    };
    consumeInterrupt.mockResolvedValue(ticket);
    const prefix = await signConnectionTicket(SECRET, OBJECT_ID, Date.now() + 60_000);

    const response = await interrupt({ ticket: `${prefix}.${secret}` });

    expect(response.status).toBe(204);
    expect(consumeInterrupt).toHaveBeenCalledWith(secret);
    expect(dispatchInterrupt).toHaveBeenCalledWith(ticket);
  });

  it('redeems a subscription-marked signed interrupt ticket', async () => {
    const secret = `subscription.${crypto.randomUUID()}`;
    const ticket = {
      secret,
      expiresAt: Date.now() + 5_000,
      grant: {
        sub: USER,
        sid: SID,
        issuedAt: 1,
        expiresAt: Math.floor(Date.now() / 1000) + 60,
        organizationId: ORGANIZATION,
      },
      target: { ...selection, instanceId: INSTANCE },
    };
    consumeInterrupt.mockResolvedValue(ticket);
    const prefix = await signConnectionTicket(SECRET, OBJECT_ID, Date.now() + 60_000, true);

    const response = await interrupt({ ticket: `${prefix}.${secret}` });

    expect(response.status).toBe(204);
    expect(consumeInterrupt).toHaveBeenCalledWith(secret);
    expect(dispatchInterrupt).toHaveBeenCalledWith(ticket);
  });

  it('rejects forged, expired, and unsigned interrupt tickets without consuming', async () => {
    const secret = crypto.randomUUID();
    const forged = await signConnectionTicket(
      'other-signing-secret',
      OBJECT_ID,
      Date.now() + 60_000
    );
    const expired = await signConnectionTicket(SECRET, OBJECT_ID, Date.now() - 1);

    expect((await interrupt({ ticket: `${forged}.${secret}` })).status).toBe(403);
    expect((await interrupt({ ticket: `${expired}.${secret}` })).status).toBe(403);
    expect((await interrupt({ ticket: `${OBJECT_ID}.${secret}` })).status).toBe(400);
    expect(consumeInterrupt).not.toHaveBeenCalled();
  });

  it('rejects a stale roster selection before dispatching', async () => {
    readInterruptFence.mockResolvedValue(null);
    expect((await interrupt()).status).toBe(409);

    readInterruptFence.mockResolvedValue({ leaseExpiresAt: Date.now() - 1 });
    expect((await interrupt()).status).toBe(409);

    readInterruptFence.mockResolvedValue({ leaseExpiresAt: Date.now() + 60_000 });
    instanceForSelection.mockResolvedValue(null);
    expect((await interrupt()).status).toBe(409);

    expect(dispatchInterrupt).not.toHaveBeenCalled();
  });

  it('mints tickets with the lease-bounded expiry and rejects a stale fence', async () => {
    const now = Date.now();
    const leaseExpiresAt = now + 2_000;
    readInterruptFence.mockResolvedValue({ leaseExpiresAt });

    expect((await mintTicket()).status).toBe(201);
    expect(mintInterrupt.mock.calls[0]?.[0]?.expiresAt).toBeGreaterThan(now);
    expect(mintInterrupt.mock.calls[0]?.[0]?.expiresAt).toBeLessThanOrEqual(leaseExpiresAt);

    readInterruptFence.mockResolvedValue(null);
    expect((await mintTicket()).status).toBe(409);
    expect(mintInterrupt).toHaveBeenCalledTimes(1);
  });
});

describe('scoped interrupt ticket signing secret availability', () => {
  it('answers retryable without allocating or consuming when the signing secret is unavailable', async () => {
    const idFromName = vi.fn(() => ({ toString: () => OBJECT_ID }));
    const idFromString = vi.fn(() => ({}));
    const get = vi.fn(() => ({ consumeInterrupt, mintInterrupt }));
    const unavailableEnv = {
      ...env,
      STS: {
        getBundle: async () => ({ status: 'denied', reason: 'identity_rejected' }),
      },
      CONNECTION_TICKET_DO: { idFromName, idFromString, get },
    } as unknown as Env;
    const secret = crypto.randomUUID();
    const expiredPrefix = await signConnectionTicket(SECRET, OBJECT_ID, Date.now() - 1);
    const prefix = await signConnectionTicket(SECRET, OBJECT_ID, Date.now() + 60_000);

    expect((await interrupt({ ticket: `${OBJECT_ID}.${secret}` }, unavailableEnv)).status).toBe(
      400
    );
    expect((await interrupt({ ticket: `${expiredPrefix}.${secret}` }, unavailableEnv)).status).toBe(
      403
    );
    expect((await mintTicket(selection, unavailableEnv)).status).toBe(503);
    expect((await interrupt({ ticket: `${prefix}.${secret}` }, unavailableEnv)).status).toBe(503);

    expect(idFromName).not.toHaveBeenCalled();
    expect(idFromString).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(mintInterrupt).not.toHaveBeenCalled();
    expect(consumeInterrupt).not.toHaveBeenCalled();
  });
});

describe('scoped interrupt failure reporting', () => {
  it('logs one bounded record for a rejected fence read without request or error details', async () => {
    const sensitive = `fence read failed for ${USER} ${ORGANIZATION} ${SID} ${SECRET}`;
    const failure = Object.assign(new Error(sensitive), { code: '40001' });
    readInterruptFence.mockRejectedValue(failure);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await mintTicket();

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'Roster unavailable' });
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith({
      event: 'tenant_interrupt_unavailable',
      stage: 'resolve_selection',
      errorClass: 'Error',
      sqlState: '40001',
      reason: 'serialization',
    });
    const logged = JSON.stringify(errorLog.mock.calls);
    for (const value of [sensitive, USER, ORGANIZATION, SID, SECRET]) {
      expect(logged).not.toContain(value);
    }
  });

  it('attributes a rejected interrupt dispatch to the dispatch stage', async () => {
    dispatchInterrupt.mockRejectedValue(new Error(`dispatch failed for ${USER} ${SID}`));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await interrupt();

    expect(response.status).toBe(503);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith({
      event: 'tenant_interrupt_unavailable',
      stage: 'dispatch_interrupt',
      errorClass: 'Error',
      sqlState: null,
      reason: 'unknown',
    });
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(USER);
  });

  it('attributes a rejected ticket mint to the mint stage', async () => {
    mintInterrupt.mockRejectedValue(new Error(`mint failed for ${ORGANIZATION} ${SECRET}`));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await mintTicket();

    expect(response.status).toBe(503);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith({
      event: 'tenant_interrupt_unavailable',
      stage: 'mint_ticket',
      errorClass: 'Error',
      sqlState: null,
      reason: 'unknown',
    });
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(ORGANIZATION);
  });

  it('attributes an unavailable signing secret to the secret read stage', async () => {
    const unavailableEnv = {
      ...env,
      STS: { getBundle: async () => ({ status: 'denied', reason: 'identity_rejected' }) },
    } as unknown as Env;
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await mintTicket(selection, unavailableEnv);

    expect(response.status).toBe(503);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith({
      event: 'tenant_interrupt_unavailable',
      stage: 'read_signing_secret',
      errorClass: 'Error',
      sqlState: null,
      reason: 'unknown',
    });
  });

  it('attributes a rejected interrupt ticket consume to the consume stage', async () => {
    const secret = crypto.randomUUID();
    consumeInterrupt.mockRejectedValue(new Error(`consume failed for ${secret}`));
    const prefix = await signConnectionTicket(SECRET, OBJECT_ID, Date.now() + 60_000);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await interrupt({ ticket: `${prefix}.${secret}` });

    expect(response.status).toBe(503);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith({
      event: 'tenant_interrupt_unavailable',
      stage: 'consume_ticket',
      errorClass: 'Error',
      sqlState: null,
      reason: 'unknown',
    });
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(secret);
  });

  it('emits no failure log on successful requests', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect((await mintTicket()).status).toBe(201);
    expect((await interrupt()).status).toBe(204);
    expect(errorLog).not.toHaveBeenCalled();
  });
});
