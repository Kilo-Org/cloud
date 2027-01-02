import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BundleBinding } from '@kilocode/secrets-client';
import { signKiloToken } from '@kilocode/worker-utils';
import { CONTROL_PLANE_DEADLINE_MS, WEBSOCKET_PROTOCOL } from '@kilocode/event-service';
import { createUtsFixture, FIXTURE_REVOKED_SUBJECT } from '@kilocode/worker-uts-auth/testing';
import type { ConnectionTicketDO } from '../do/connection-ticket-do';
import type { UserSessionDO } from '../do/user-session-do';
import { resolveTicketMintBudgetMs, TICKET_MINT_BUDGET_MS } from '../ticket-mint-budget';
import { UTS_SOCKET_RECHECK_INTERVAL_MS } from '../uts-session';
import { parseConnectionTicket, signConnectionTicket, signConnectionTicketV2 } from '../ticket-mac';
import { getWorkerDb } from '@kilocode/db/client';
import { selectAccountRows } from './setup';
import {
  USER_AUTH_OBSERVATION_EVENT,
  resetUserAuthObservation,
} from '@kilocode/worker-utils/user-auth-observation';

const TEST_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256';
const TEST_TICKET_MINT_BUDGET_MS = 250;
const ACCEPTED_PROTOCOL = 'kilo.events.v1';

/** The pool's `STS` binding (the stub), restored after each test replaces it. */
const stubSts = Object.getOwnPropertyDescriptor(env, 'STS');

/**
 * The pool runs production, which reads NEXTAUTH_SECRET only over `STS`. Each test gets a fresh
 * binding, since the reader keeps one bundle per binding for the isolate.
 */
function serveBundle(getBundle: BundleBinding['getBundle']): void {
  const binding: BundleBinding = { getBundle };
  Object.defineProperty(env, 'STS', { configurable: true, value: binding });
}

/** Binds a short mint budget for one test and returns the restore step. */
function serveMintBudgetMs(ms: number): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(env, 'TICKET_MINT_BUDGET_MS');
  Object.defineProperty(env, 'TICKET_MINT_BUDGET_MS', { configurable: true, value: String(ms) });
  return () => {
    if (descriptor === undefined) Reflect.deleteProperty(env, 'TICKET_MINT_BUDGET_MS');
    else Object.defineProperty(env, 'TICKET_MINT_BUDGET_MS', descriptor);
  };
}

/** Replaces the rate limiter binding for one test and returns the restore step. */
function serveRateLimiter(
  limit: (options: { key: string }) => Promise<{ success: boolean }>
): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(env, 'TICKET_MINT_RATE_LIMITER');
  Object.defineProperty(env, 'TICKET_MINT_RATE_LIMITER', {
    configurable: true,
    enumerable: true,
    value: { limit },
  });
  return () => {
    if (descriptor === undefined) Reflect.deleteProperty(env, 'TICKET_MINT_RATE_LIMITER');
    else Object.defineProperty(env, 'TICKET_MINT_RATE_LIMITER', descriptor);
  };
}

/** Replaces the UTS feed binding for one test and returns the restore step. */
function serveUtsFeed(feed: unknown): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(env, 'UTS_FEED');
  Object.defineProperty(env, 'UTS_FEED', { configurable: true, value: feed });
  return () => {
    if (descriptor === undefined) Reflect.deleteProperty(env, 'UTS_FEED');
    else Object.defineProperty(env, 'UTS_FEED', descriptor);
  };
}

function ticketNamespace(): DurableObjectNamespace<ConnectionTicketDO> {
  return (env as unknown as { CONNECTION_TICKET_DO: DurableObjectNamespace<ConnectionTicketDO> })
    .CONNECTION_TICKET_DO;
}

type StoredTicket = {
  userId: string;
  deviceSessionId?: string;
  expiresAt: number;
  utsSession?: {
    sub: string;
    sid: string;
    issuedAt: number;
    expiresAt: number;
    kid?: string;
  };
};

/** Stores a ticket the way `/connect-ticket` does and returns its wire form. */
async function storeTicket(state: StoredTicket): Promise<{
  ticket: string;
  secret: string;
  stub: DurableObjectStub<ConnectionTicketDO>;
}> {
  const id = ticketNamespace().newUniqueId();
  const stub = ticketNamespace().get(id);
  const secret = crypto.randomUUID();
  await stub.mint({ ...state, secret });
  const prefix = await signConnectionTicket(TEST_JWT_SECRET, id.toString(), state.expiresAt);
  return { ticket: `${prefix}.${secret}`, secret, stub };
}

async function ticketStorageKey(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return `ticket:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** Every stored key and the alarm an object holds, proving a burned ticket left nothing behind. */
async function ticketStorage(stub: DurableObjectStub<ConnectionTicketDO>): Promise<{
  ticket: unknown;
  sentinel: unknown;
  alarm: number | null;
  keys: string[];
}> {
  return runInDurableObject(stub, async (_instance: ConnectionTicketDO, state) => ({
    ticket: await state.storage.get('ticket'),
    sentinel: await state.storage.get('sentinel'),
    alarm: await state.storage.getAlarm(),
    keys: [...(await state.storage.list()).keys()],
  }));
}

function workerEnv(): string {
  return (env as unknown as { WORKER_ENV: string }).WORKER_ENV;
}

async function chatToken(userId: string): Promise<string> {
  const { token } = await signKiloToken({
    userId,
    pepper: null,
    secret: TEST_JWT_SECRET,
    expiresInSeconds: 3600,
    env: workerEnv(),
    extra: { tokenSource: 'kilo-chat' },
  });
  return token;
}

async function mintTicket(userId: string): Promise<string> {
  const token = await chatToken(userId);
  const res = await SELF.fetch('https://events.test/connect-ticket', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
  expect(res.status).toBe(200);
  const body = await res.json<{ ticket: string }>();
  return body.ticket;
}

async function connect(ticket: string): Promise<Response> {
  return SELF.fetch(`https://events.test/connect?ticket=${ticket}`, {
    headers: {
      Upgrade: 'websocket',
      'Sec-WebSocket-Protocol': ACCEPTED_PROTOCOL,
    },
  });
}

it.each([false, true])('rechecks a device-bound ticket (lookup failure: %s)', async fails => {
  const log = vi.spyOn(console, fails ? 'error' : 'warn').mockImplementation(() => {});
  serveBundle(readBundle);
  try {
    if (fails) selectAccountRows.mockRejectedValueOnce(new Error('local fixture failure'));
    else selectAccountRows.mockResolvedValueOnce([]);
    const { ticket } = await storeTicket({
      userId: 'user-1',
      deviceSessionId: crypto.randomUUID(),
      expiresAt: Date.now() + 30_000,
    });
    expect((await connect(ticket)).status).toBe(fails ? 503 : 401);
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({
        event: fails ? 'device_session_check_failed' : 'device_session_revoked',
        receiver: 'event-service',
        stage: 'socket_admission',
        ...(fails ? { errorClass: 'DeviceSessionLookupError' } : {}),
      })
    );
  } finally {
    log.mockRestore();
    if (stubSts === undefined) Reflect.deleteProperty(env, 'STS');
    else Object.defineProperty(env, 'STS', stubSts);
  }
});

const readBundle = vi.fn<BundleBinding['getBundle']>(async () => ({
  status: 'ok',
  workload: 'event-service',
  environment: 'production',
  etag: '"0123456789abcdef"',
  stale: false,
  fetchedAt: '2026-11-27T00:00:00.000Z',
  secrets: { NEXTAUTH_SECRET: { value: TEST_JWT_SECRET, version: 1 } },
  missing: [],
}));

describe('event-service WebSocket connection tickets', () => {
  beforeEach(() => {
    readBundle.mockClear();
    serveBundle(readBundle);
  });

  afterEach(() => {
    if (stubSts === undefined) Reflect.deleteProperty(env, 'STS');
    else Object.defineProperty(env, 'STS', stubSts);
  });

  it('answers 429 without opening Postgres, observing auth, or allocating a ticket once the account spent its mint budget', async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const restoreLimiter = serveRateLimiter(limit);
    const allocate = vi.spyOn(ticketNamespace(), 'idFromName');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    resetUserAuthObservation();
    vi.mocked(getWorkerDb).mockClear();
    selectAccountRows.mockClear();
    try {
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${await chatToken('user-rate-limited')}` },
      });
      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).toBe('60');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ error: 'Too many connection tickets' });
      expect(limit).toHaveBeenCalledExactlyOnceWith({ key: 'user-rate-limited' });
      expect(vi.mocked(getWorkerDb)).not.toHaveBeenCalled();
      expect(selectAccountRows).not.toHaveBeenCalled();
      expect(allocate).not.toHaveBeenCalled();
      expect(JSON.stringify(info.mock.calls)).not.toContain(USER_AUTH_OBSERVATION_EVENT);
    } finally {
      resetUserAuthObservation();
      info.mockRestore();
      allocate.mockRestore();
      restoreLimiter();
    }
  });

  it('answers 429 for a rate-limited UTS bearer without opening Postgres or allocating a ticket', async () => {
    const fixture = await createUtsFixture('production');
    const restoreFeed = serveUtsFeed(fixture.feed);
    const limit = vi.fn(async () => ({ success: false }));
    const restoreLimiter = serveRateLimiter(limit);
    const allocate = vi.spyOn(ticketNamespace(), 'idFromName');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    resetUserAuthObservation();
    vi.mocked(getWorkerDb).mockClear();
    selectAccountRows.mockClear();
    try {
      const token = await fixture.mint({
        aud: 'event-service',
        scope: 'event-service:events.subscribe',
        sub: 'user-uts-rate-limited',
      });
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).toBe('60');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ error: 'Too many connection tickets' });
      expect(limit).toHaveBeenCalledExactlyOnceWith({ key: 'user-uts-rate-limited' });
      expect(vi.mocked(getWorkerDb)).not.toHaveBeenCalled();
      expect(selectAccountRows).not.toHaveBeenCalled();
      expect(allocate).not.toHaveBeenCalled();
      expect(JSON.stringify(info.mock.calls)).not.toContain(USER_AUTH_OBSERVATION_EVENT);
    } finally {
      resetUserAuthObservation();
      info.mockRestore();
      allocate.mockRestore();
      restoreLimiter();
      restoreFeed();
    }
  });

  it('does not consume rate-limit quota for an invalid legacy bearer', async () => {
    const limit = vi.fn(async () => ({ success: true }));
    const restoreLimiter = serveRateLimiter(limit);
    vi.mocked(getWorkerDb).mockClear();
    selectAccountRows.mockClear();
    try {
      const token = await chatToken('user-invalid-signature');
      const [header, payload, signature] = token.split('.');
      const tampered = `${header}.${payload}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${tampered}` },
      });
      expect(res.status).toBe(401);
      expect(limit).not.toHaveBeenCalled();
      expect(vi.mocked(getWorkerDb)).not.toHaveBeenCalled();
      expect(selectAccountRows).not.toHaveBeenCalled();
    } finally {
      restoreLimiter();
    }
  });

  it('calls the rate limiter once for a verified legacy bearer before account lookup', async () => {
    const limit = vi.fn(async () => ({ success: true }));
    const restoreLimiter = serveRateLimiter(limit);
    vi.mocked(getWorkerDb).mockClear();
    selectAccountRows.mockClear();
    try {
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${await chatToken('user-rate-limiter-once')}` },
      });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ ticket: expect.any(String) });
      expect(limit).toHaveBeenCalledExactlyOnceWith({ key: 'user-rate-limiter-once' });
      expect(vi.mocked(getWorkerDb)).toHaveBeenCalledTimes(1);
      expect(selectAccountRows).toHaveBeenCalledTimes(1);
    } finally {
      restoreLimiter();
    }
  });

  it('allows local web origin preflight for connect-ticket authorization', async () => {
    const res = await SELF.fetch('https://events.test/connect-ticket', {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:3000',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Authorization',
      },
    });

    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:3000');
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
  });

  it('mints an opaque ticket instead of returning a JWT-shaped credential', async () => {
    const ticket = await mintTicket('user-ticket-mint');

    expect(ticket).not.toContain('kilo.jwt.');
    expect(ticket).not.toMatch(/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
  });

  it('mints on a warm named shard and leaves sibling tickets redeemable after one redeem', async () => {
    const namespace = ticketNamespace();
    const idFromName = vi.spyOn(namespace, 'idFromName');
    const newUniqueId = vi.spyOn(namespace, 'newUniqueId');
    let ticket: string;
    let shardName = '';
    try {
      ticket = await mintTicket('user-ticket-shard-routing');
      expect(idFromName).toHaveBeenCalledTimes(1);
      shardName = idFromName.mock.calls[0]![0];
      expect(shardName).toMatch(/^ticket-shard-(?:[0-9]|1[0-5])$/);
      expect(newUniqueId).not.toHaveBeenCalled();
    } finally {
      idFromName.mockRestore();
      newUniqueId.mockRestore();
    }

    const parsed = parseConnectionTicket(ticket);
    if (parsed === null) throw new Error('expected a parseable ticket');
    const shardId = namespace.idFromName(shardName);
    expect(parsed.objectId).toBe(shardId.toString());
    const stub = namespace.get(shardId);
    const primaryKey = await ticketStorageKey(parsed.secret);
    const siblingSecret = crypto.randomUUID();
    const siblingKey = await ticketStorageKey(siblingSecret);
    const inspect = () =>
      runInDurableObject(stub, async (_instance: ConnectionTicketDO, state) => ({
        marker: await state.storage.get('_shard'),
        legacy: await state.storage.get('ticket'),
        primaryPresent: (await state.storage.get(primaryKey)) !== undefined,
        siblingPresent: (await state.storage.get(siblingKey)) !== undefined,
      }));
    expect(await inspect()).toEqual({
      marker: true,
      legacy: undefined,
      primaryPresent: true,
      siblingPresent: false,
    });

    const siblingExpiresAt = Date.now() + 30_000;
    await stub.mint(
      {
        userId: 'user-ticket-shard-sibling',
        secret: siblingSecret,
        expiresAt: siblingExpiresAt,
      },
      { sharded: true }
    );
    const siblingPrefix = await signConnectionTicketV2(
      TEST_JWT_SECRET,
      parsed.objectId,
      siblingExpiresAt,
      siblingSecret
    );
    const siblingTicket = `${siblingPrefix}.${siblingSecret}`;

    const primary = await connect(ticket);
    expect(primary.status).toBe(101);
    primary.webSocket?.accept();
    primary.webSocket?.close();
    expect(await inspect()).toEqual({
      marker: true,
      legacy: undefined,
      primaryPresent: false,
      siblingPresent: true,
    });

    const sibling = await connect(siblingTicket);
    expect(sibling.status).toBe(101);
    sibling.webSocket?.accept();
    sibling.webSocket?.close();
    expect(await inspect()).toEqual({
      marker: true,
      legacy: undefined,
      primaryPresent: false,
      siblingPresent: false,
    });
  });

  it('rejects a forged secret for a real ticket prefix without touching ConnectionTicketDO', async () => {
    const ticket = await mintTicket('user-ticket-forged-secret');
    const [prefix] = ticket.split('.') as [string];
    const forged = `${prefix}.${crypto.randomUUID()}`;
    const namespace = ticketNamespace();
    const idFromString = vi.spyOn(namespace, 'idFromString');
    const get = vi.spyOn(namespace, 'get');
    try {
      const res = await connect(forged);
      expect(res.status).toBe(401);
      expect(idFromString).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    } finally {
      idFromString.mockRestore();
      get.mockRestore();
    }

    const genuine = await connect(ticket);
    expect(genuine.status).toBe(101);
    genuine.webSocket?.accept();
    genuine.webSocket?.close();
  });

  it('redeems a pre-cutover v1 ticket on a legacy single-ticket object', async () => {
    const { ticket } = await storeTicket({
      userId: 'user-legacy-v1-ticket',
      expiresAt: Date.now() + 30_000,
    });
    const res = await connect(ticket);
    expect(res.status).toBe(101);
    res.webSocket?.accept();
    res.webSocket?.close();
  });

  it('authenticates a legacy device-bound connect-ticket with one account and device lookup', async () => {
    const deviceSessionId = crypto.randomUUID();
    const { token } = await signKiloToken({
      userId: 'user-legacy-device-ticket',
      pepper: null,
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: workerEnv(),
      extra: { tokenSource: 'kilo-chat', deviceSessionId },
    });
    vi.mocked(getWorkerDb).mockClear();
    selectAccountRows.mockClear();

    const res = await SELF.fetch('https://events.test/connect-ticket', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ticket: expect.any(String) });
    expect(vi.mocked(getWorkerDb)).toHaveBeenCalledTimes(1);
    expect(selectAccountRows).toHaveBeenCalledTimes(1);
  });

  it('looks up a device session once per upgrade and zero times without one', async () => {
    const deviceSessionId = crypto.randomUUID();
    const { ticket: deviceTicket } = await storeTicket({
      userId: 'user-single-device-lookup',
      deviceSessionId,
      expiresAt: Date.now() + 30_000,
    });
    selectAccountRows.mockClear();
    const deviceUpgrade = await connect(deviceTicket);
    expect(deviceUpgrade.status).toBe(101);
    expect(deviceUpgrade.headers.get('Sec-WebSocket-Protocol')).toBe(ACCEPTED_PROTOCOL);
    expect(selectAccountRows).toHaveBeenCalledTimes(1);
    deviceUpgrade.webSocket?.accept();
    deviceUpgrade.webSocket?.close();

    const { ticket: plainTicket } = await storeTicket({
      userId: 'user-no-device-lookup',
      expiresAt: Date.now() + 30_000,
    });
    selectAccountRows.mockClear();
    const plainUpgrade = await connect(plainTicket);
    expect(plainUpgrade.status).toBe(101);
    expect(selectAccountRows).not.toHaveBeenCalled();
    plainUpgrade.webSocket?.accept();
    plainUpgrade.webSocket?.close();
  });

  it('rejects a non-device ticket minted before closeAllSockets even when mintedAt is spoofed', async () => {
    const userId = 'user-ticket-revocation-watermark';
    const ticket = await mintTicket(userId);
    const session = env.USER_SESSION_DO.get(env.USER_SESSION_DO.idFromName(userId));
    await session.closeAllSockets();
    const spoofedMintedAt = Date.now() + 60_000;
    const refused = await SELF.fetch(
      `https://events.test/connect?ticket=${ticket}&mintedAt=${spoofedMintedAt}`,
      { headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': ACCEPTED_PROTOCOL } }
    );
    expect(refused.status).toBe(401);

    await new Promise(resolve => setTimeout(resolve, 5));
    const freshTicket = await mintTicket(userId);
    const accepted = await connect(freshTicket);
    expect(accepted.status).toBe(101);
    accepted.webSocket?.accept();
    accepted.webSocket?.close();
  });

  it('accepts a fresh ticket once and echoes only the constant subprotocol', async () => {
    expect(WEBSOCKET_PROTOCOL).toBe(ACCEPTED_PROTOCOL);
    const ticket = await mintTicket('user-ticket-fresh');

    const first = await connect(ticket);
    expect(first.status).toBe(101);
    expect(first.headers.get('Sec-WebSocket-Protocol')).toBe(ACCEPTED_PROTOCOL);
    expect(first.headers.get('Sec-WebSocket-Protocol')).not.toContain(ticket);
    first.webSocket?.accept();
    first.webSocket?.close();

    const replay = await connect(ticket);
    expect(replay.status).toBe(401);
  });

  it('mints dual-reader tickets for the authenticated user and serves their stream', async () => {
    const userId = 'user-uts-ticket';
    const otherId = 'other-uts-ticket';
    const fixture = await createUtsFixture('production');
    const scope = 'event-service:events.subscribe';
    const claims = { aud: 'event-service', scope, sub: userId };
    const valid = await fixture.mint(claims);
    const legacy = await chatToken(userId);
    const post = (token: string) =>
      SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
    const metadata = () => SELF.fetch('https://events.test/.well-known/oauth-protected-resource');
    const realNow = Date.now;
    let advanceMs = 0;
    const clock = vi.spyOn(Date, 'now');
    const feed = Object.getOwnPropertyDescriptor(env, 'UTS_FEED');
    const mint = vi.spyOn(ticketNamespace(), 'idFromName');
    const refusal = async (label: string, token: string, status: number) => {
      const allocations = mint.mock.calls.length;
      const response = await post(token);
      expect(response.status, label).toBe(status);
      expect(mint, label).toHaveBeenCalledTimes(allocations);
      return response;
    };
    try {
      // Sign an old head without aging the token or waiting for bootstrap retries in real time.
      clock.mockImplementation(() => realNow() - 86_400_000);
      const staleBootstrap = fixture.feed.bootstrap();
      clock.mockImplementation(() => realNow() + advanceMs);
      const bootstrap = vi
        .fn(fixture.feed.bootstrap)
        .mockResolvedValueOnce({ status: 'unavailable', retryAfterSeconds: 5 })
        .mockResolvedValueOnce(await staleBootstrap);
      const calls = { ...fixture.calls };
      const testFeed = { ...fixture.feed, bootstrap };
      Object.defineProperty(env, 'UTS_FEED', { configurable: true, value: testFeed });
      expect((await metadata()).status).toBe(200);
      expect((await post(legacy)).status).toBe(200);
      expect(fixture.calls).toEqual(calls);
      expect(bootstrap).not.toHaveBeenCalled();
      expect(mint).toHaveBeenCalledTimes(1);
      expect(readBundle).toHaveBeenCalledTimes(1);
      readBundle.mockClear();
      serveBundle(readBundle);

      Reflect.deleteProperty(env, 'UTS_FEED');
      await refusal('missing feed binding', valid, 500);
      expect((await metadata()).status).toBe(404);
      Object.defineProperty(env, 'UTS_FEED', { configurable: true, value: testFeed });
      const resource = await metadata();
      expect(resource.status).toBe(200);
      await expect(resource.json()).resolves.toEqual({
        resource: 'https://events.kiloapps.io',
        authorization_servers: [fixture.issuer],
        bearer_methods_supported: ['header'],
        scopes_supported: [scope],
      });
      expect(fixture.calls).toEqual(calls);
      expect(bootstrap).not.toHaveBeenCalled();

      for (const [index, reason] of ['unavailable feed', 'stale signed head'].entries()) {
        const response = await refusal(reason, valid, 503);
        const retryAfter = Number(response.headers.get('Retry-After'));
        expect(retryAfter, reason).toBeGreaterThan(0);
        expect(bootstrap, reason).toHaveBeenCalledTimes(index + 1);
        expect(readBundle, reason).not.toHaveBeenCalled();
        advanceMs += retryAfter * 1_000 + 1;
      }

      for (const [label, token, status] of [
        ['audience', await fixture.mint({ ...claims, aud: 'kilo-chat' }), 403],
        ['scope', await fixture.mint({ ...claims, scope: 'event-service:events.publish' }), 403],
        ['expiry', await fixture.mint({ ...claims, iat: 1_000, exp: 1_600 }), 401],
        ['revocation', await fixture.mint({ ...claims, sub: FIXTURE_REVOKED_SUBJECT }), 401],
        ['organization', await fixture.mint({ ...claims, org: 'fixture-org' }), 403],
        ['environment', await fixture.mint({ ...claims, env: 'development' }), 401],
        ['STS issuer', await fixture.mint({ ...claims, iss: 'https://sts.kilo-sts.dev' }), 401],
        ['PAT', `kilo_pat_${'A'.repeat(49)}`, 401],
        ['delegated actor', await fixture.mint({ ...claims, act: { sub: otherId } }), 403],
      ] as const) {
        await refusal(label, token, status);
        expect(readBundle, label).not.toHaveBeenCalled();
      }

      selectAccountRows.mockResolvedValueOnce([
        { api_token_pepper: null, blocked_at: null, blocked_reason: 'fixture block' },
      ]);
      await refusal('blocked account', valid, 401);
      selectAccountRows.mockResolvedValueOnce([]);
      await refusal('missing account', valid, 401);
      expect(readBundle).not.toHaveBeenCalled();
      expect(mint).toHaveBeenCalledTimes(1);
      expect(bootstrap).toHaveBeenCalledTimes(3);
      expect(fixture.calls).toEqual({ ...calls, bootstrap: calls.bootstrap + 1 });

      expect((await post(legacy)).status).toBe(200);
      const response = await post(valid);
      expect(response.status).toBe(200);
      expect(bootstrap).toHaveBeenCalledTimes(3);
      expect(fixture.calls).toEqual({ ...calls, bootstrap: calls.bootstrap + 1 });
      expect(mint).toHaveBeenCalledTimes(3);

      const { ticket } = await response.json<{ ticket: string }>();
      const upgrade = await connect(ticket);
      expect(upgrade.status).toBe(101);
      expect(upgrade.headers.get('Sec-WebSocket-Protocol')).toBe(ACCEPTED_PROTOCOL);
      const ws = upgrade.webSocket;
      if (ws === null) throw new Error('expected an upgraded WebSocket');
      ws.accept();
      try {
        const context = 'fixture:uts-ticket';
        const user = env.USER_SESSION_DO.get(env.USER_SESSION_DO.idFromName(userId));
        const other = env.USER_SESSION_DO.get(env.USER_SESSION_DO.idFromName(otherId));
        const { promise: message, resolve } = Promise.withResolvers<MessageEvent>();
        ws.addEventListener('message', resolve, { once: true });
        ws.send(JSON.stringify({ type: 'context.subscribe', contexts: [context] }));
        await expect.poll(() => user.hasContext(context)).toBe(true);
        await expect(other.pushEvent(context, 'sample', { expected: false })).resolves.toBe(false);
        await expect(user.pushEvent(context, 'sample', { expected: true })).resolves.toBe(true);
        expect(JSON.parse((await message).data)).toEqual({
          type: 'event',
          context,
          event: 'sample',
          payload: { expected: true },
          seq: 1,
        });
        expect((await connect(ticket)).status).toBe(401);
      } finally {
        ws.close();
      }
    } finally {
      clock.mockRestore();
      selectAccountRows.mockReset();
      mint.mockRestore();
      if (feed === undefined) Reflect.deleteProperty(env, 'UTS_FEED');
      else Object.defineProperty(env, 'UTS_FEED', feed);
    }
  });

  it('refuses an expired UTS access token with 401 without consuming quota or allocating a ticket', async () => {
    const fixture = await createUtsFixture('production');
    const restoreFeed = serveUtsFeed(fixture.feed);
    const limit = vi.fn(async () => ({ success: true }));
    const restoreLimiter = serveRateLimiter(limit);
    const mint = vi.spyOn(ticketNamespace(), 'idFromName');
    vi.mocked(getWorkerDb).mockClear();
    selectAccountRows.mockClear();
    try {
      const now = Math.floor(Date.now() / 1000);
      const token = await fixture.mint({
        aud: 'event-service',
        scope: 'event-service:events.subscribe',
        sub: 'user-uts-expired-token',
        iat: now - 10,
        exp: now - 1,
      });
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(401);
      expect(limit).not.toHaveBeenCalled();
      expect(vi.mocked(getWorkerDb)).not.toHaveBeenCalled();
      expect(selectAccountRows).not.toHaveBeenCalled();
      expect(mint).not.toHaveBeenCalled();
    } finally {
      mint.mockRestore();
      restoreLimiter();
      restoreFeed();
    }
  });

  it('caps a live UTS ticket expiry to the UTS token expiry', async () => {
    const fixture = await createUtsFixture('production');
    const feed = Object.getOwnPropertyDescriptor(env, 'UTS_FEED');
    try {
      Object.defineProperty(env, 'UTS_FEED', { configurable: true, value: fixture.feed });
      const userId = 'user-uts-short-ticket';
      const now = Math.floor(Date.now() / 1000);
      const tokenExpiresAt = now + 5;
      const token = await fixture.mint({
        aud: 'event-service',
        scope: 'event-service:events.subscribe',
        sub: userId,
        iat: now,
        exp: tokenExpiresAt,
      });
      selectAccountRows.mockResolvedValueOnce([
        {
          api_token_pepper: null,
          blocked_at: null,
          blocked_reason: null,
          device_session_active: true,
        },
      ]);
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      const { ticket } = await res.json<{ ticket: string }>();
      const parsed = parseConnectionTicket(ticket);
      if (parsed === null) throw new Error('expected a parseable ticket');
      expect(parsed.expiresAt).toBe(tokenExpiresAt * 1000);
      expect(parsed.expiresAt).toBeLessThan(Date.now() + 30_000);
      const stub = ticketNamespace().get(ticketNamespace().idFromString(parsed.objectId));
      const keyedKey = await ticketStorageKey(parsed.secret);
      const stored = await runInDurableObject(stub, async (_instance, state) => ({
        marker: await state.storage.get('_shard'),
        legacy: await state.storage.get('ticket'),
        keyed: await state.storage.get(keyedKey),
      }));
      expect(stored.marker).toBe(true);
      expect(stored.legacy).toBeUndefined();
      expect(stored.keyed).toMatchObject({
        expiresAt: tokenExpiresAt * 1000,
        utsSession: { sub: userId, expiresAt: tokenExpiresAt },
      });
    } finally {
      if (feed === undefined) Reflect.deleteProperty(env, 'UTS_FEED');
      else Object.defineProperty(env, 'UTS_FEED', feed);
    }
  });

  it('rejects and burns UTS tickets whose session expired or subject mismatches', async () => {
    const now = Math.floor(Date.now() / 1000);
    const sid = crypto.randomUUID();
    const expired = await storeTicket({
      userId: 'user-uts-ticket-expired',
      expiresAt: Date.now() + 30_000,
      utsSession: {
        sub: 'user-uts-ticket-expired',
        sid,
        issuedAt: now - 10,
        expiresAt: now - 1,
      },
    });
    expect((await connect(expired.ticket)).status).toBe(401);
    expect((await ticketStorage(expired.stub)).keys).toEqual([]);

    const mismatch = await storeTicket({
      userId: 'user-uts-ticket-mismatch-a',
      expiresAt: Date.now() + 30_000,
      utsSession: {
        sub: 'user-uts-ticket-mismatch-b',
        sid: crypto.randomUUID(),
        issuedAt: now,
        expiresAt: now + 600,
      },
    });
    expect((await connect(mismatch.ticket)).status).toBe(401);
    expect((await ticketStorage(mismatch.stub)).keys).toEqual([]);
  });

  it('rechecks UTS session revocation against the feed at /connect', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    const feed = Object.getOwnPropertyDescriptor(env, 'UTS_FEED');
    try {
      Object.defineProperty(env, 'UTS_FEED', { configurable: true, value: fixture.feed });
      const userId = 'user-uts-revoked-at-connect';
      const sid = crypto.randomUUID();
      const token = await fixture.mint({
        aud: 'event-service',
        scope: 'event-service:events.subscribe',
        sub: userId,
        sid,
      });
      selectAccountRows.mockResolvedValueOnce([
        {
          api_token_pepper: null,
          blocked_at: null,
          blocked_reason: null,
          device_session_active: true,
        },
      ]);
      const post = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(post.status).toBe(200);
      const { ticket } = await post.json<{ ticket: string }>();

      fixture.setHeadAgeSeconds(0);
      await fixture.setRevokedSessions([sid]);
      expect((await connect(ticket)).status).toBe(401);
    } finally {
      if (feed === undefined) Reflect.deleteProperty(env, 'UTS_FEED');
      else Object.defineProperty(env, 'UTS_FEED', feed);
    }
  });

  it('refreshes the UTS revocation feed once per /connect upgrade', async () => {
    const fixture = await createUtsFixture('production');
    const feed = Object.getOwnPropertyDescriptor(env, 'UTS_FEED');
    try {
      Object.defineProperty(env, 'UTS_FEED', { configurable: true, value: fixture.feed });
      const userId = 'user-uts-single-refresh';
      const token = await fixture.mint({
        aud: 'event-service',
        scope: 'event-service:events.subscribe',
        sub: userId,
      });
      const post = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(post.status).toBe(200);
      const { ticket } = await post.json<{ ticket: string }>();

      fixture.calls.head = 0;
      fixture.calls.list = 0;
      fixture.calls.bootstrap = 0;
      fixture.calls.jwks = 0;

      const upgrade = await connect(ticket);
      expect(upgrade.status).toBe(101);
      upgrade.webSocket?.accept();
      upgrade.webSocket?.close();

      expect(fixture.calls.head).toBe(1);
      expect(fixture.calls.list).toBe(0);
    } finally {
      if (feed === undefined) Reflect.deleteProperty(env, 'UTS_FEED');
      else Object.defineProperty(env, 'UTS_FEED', feed);
    }
  });

  it('denies a revoked UTS session at the edge with no feed RPC and no UserSessionDO wake', async () => {
    const fixture = await createUtsFixture('production');
    const feed = Object.getOwnPropertyDescriptor(env, 'UTS_FEED');
    try {
      Object.defineProperty(env, 'UTS_FEED', { configurable: true, value: fixture.feed });
      const userId = 'user-uts-edge-revoked';
      const sid = crypto.randomUUID();
      const token = await fixture.mint({
        aud: 'event-service',
        scope: 'event-service:events.subscribe',
        sub: userId,
        sid,
      });
      const post = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(post.status).toBe(200);
      const { ticket } = await post.json<{ ticket: string }>();

      fixture.setHeadAgeSeconds(0);
      await fixture.setRevokedSessions([sid]);
      // A fresh binding object gives the Worker a cold verifier, whose bootstrap loads the
      // revoked list into the isolate's held feed copy without changing the ticket's identity.
      Object.defineProperty(env, 'UTS_FEED', {
        configurable: true,
        value: { ...fixture.feed },
      });
      const owner = await fixture.mint({
        aud: 'event-service',
        scope: 'event-service:events.subscribe',
        sub: 'user-uts-edge-revoked-warm',
      });
      const warm = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${owner}` },
      });
      expect(warm.status).toBe(200);

      fixture.calls.head = 0;
      fixture.calls.list = 0;
      fixture.calls.bootstrap = 0;
      fixture.calls.jwks = 0;
      const getSession = vi.spyOn(env.USER_SESSION_DO, 'get');
      try {
        expect((await connect(ticket)).status).toBe(401);
        expect(fixture.calls).toEqual({ head: 0, list: 0, bootstrap: 0, jwks: 0 });
        expect(getSession).not.toHaveBeenCalled();
      } finally {
        getSession.mockRestore();
      }
    } finally {
      if (feed === undefined) Reflect.deleteProperty(env, 'UTS_FEED');
      else Object.defineProperty(env, 'UTS_FEED', feed);
    }
  });

  it('accepts a UTS ticket from a cold Worker isolate through the DO refresh', async () => {
    const fixture = await createUtsFixture('production');
    const feed = Object.getOwnPropertyDescriptor(env, 'UTS_FEED');
    try {
      Object.defineProperty(env, 'UTS_FEED', { configurable: true, value: fixture.feed });
      const userId = 'user-uts-cold-worker';
      const now = Math.floor(Date.now() / 1000);
      const { ticket } = await storeTicket({
        userId,
        expiresAt: Date.now() + 30_000,
        utsSession: {
          sub: userId,
          sid: crypto.randomUUID(),
          issuedAt: now,
          expiresAt: now + 600,
        },
      });

      Object.defineProperty(env, 'UTS_FEED', {
        configurable: true,
        value: { ...fixture.feed },
      });

      const upgrade = await connect(ticket);
      expect(upgrade.status).toBe(101);
      upgrade.webSocket?.accept();
      upgrade.webSocket?.close();
    } finally {
      if (feed === undefined) Reflect.deleteProperty(env, 'UTS_FEED');
      else Object.defineProperty(env, 'UTS_FEED', feed);
    }
  });

  it('forwards verified UTS session metadata and closes the socket when revoked on alarm', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    const feed = Object.getOwnPropertyDescriptor(env, 'UTS_FEED');
    try {
      Object.defineProperty(env, 'UTS_FEED', { configurable: true, value: fixture.feed });
      const userId = 'user-uts-socket-revoked';
      const sid = crypto.randomUUID();
      const token = await fixture.mint({
        aud: 'event-service',
        scope: 'event-service:events.subscribe',
        sub: userId,
        sid,
      });
      selectAccountRows.mockResolvedValueOnce([
        {
          api_token_pepper: null,
          blocked_at: null,
          blocked_reason: null,
          device_session_active: true,
        },
      ]);
      const post = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(post.status).toBe(200);
      const { ticket } = await post.json<{ ticket: string }>();
      const upgrade = await connect(ticket);
      expect(upgrade.status).toBe(101);
      const ws = upgrade.webSocket!;
      ws.accept();
      try {
        const session = env.USER_SESSION_DO.get(env.USER_SESSION_DO.idFromName(userId));
        const forwarded = await runInDurableObject(session, async (_instance, state) => ({
          attachment: state.getWebSockets()[0]?.deserializeAttachment(),
          alarm: await state.storage.getAlarm(),
        }));
        expect(forwarded.attachment).toMatchObject({ utsSid: sid, utsSub: userId });
        expect(forwarded.alarm).toBeTypeOf('number');

        await runInDurableObject(session, async (_instance, state) => {
          const server = state.getWebSockets()[0]!;
          const attachment = server.deserializeAttachment() as Record<string, unknown>;
          server.serializeAttachment({
            ...attachment,
            utsRevocationCheckedAt: Date.now() - UTS_SOCKET_RECHECK_INTERVAL_MS - 1000,
          });
        });
        fixture.setHeadAgeSeconds(0);
        await fixture.setRevokedSessions([sid]);
        const closed = new Promise<number>(resolve => {
          ws.addEventListener('close', event => resolve(event.code));
        });
        await runInDurableObject(session, async instance => {
          await instance.alarm();
        });
        expect(await closed).toBe(1008);
      } finally {
        ws.close();
      }
    } finally {
      if (feed === undefined) Reflect.deleteProperty(env, 'UTS_FEED');
      else Object.defineProperty(env, 'UTS_FEED', feed);
    }
  });

  it('strips client-supplied internal UTS headers from legacy socket upgrades', async () => {
    const userId = 'user-legacy-forged-uts';
    const ticket = await mintTicket(userId);
    const now = Math.floor(Date.now() / 1000);
    const res = await SELF.fetch(`https://events.test/connect?ticket=${ticket}`, {
      headers: {
        Upgrade: 'websocket',
        'Sec-WebSocket-Protocol': ACCEPTED_PROTOCOL,
        'x-kilo-uts-sub': userId,
        'x-kilo-uts-sid': crypto.randomUUID(),
        'x-kilo-uts-issued-at': String(now),
        'x-kilo-uts-expires-at': String(now + 600),
        'x-kilo-uts-kid': 'uts-token-forged',
      },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    try {
      const session = env.USER_SESSION_DO.get(env.USER_SESSION_DO.idFromName(userId));
      const attachments = await runInDurableObject(session, async (_instance, state) =>
        state.getWebSockets().map(socket => socket.deserializeAttachment())
      );
      expect(attachments).toEqual([{ contexts: [], seq: 0, acked: 0, ackReceived: false }]);
    } finally {
      ws.close();
    }
  });

  it('answers retryable 503 when the revocation feed is unavailable at /connect', async () => {
    const fixture = await createUtsFixture('production');
    const feed = Object.getOwnPropertyDescriptor(env, 'UTS_FEED');
    try {
      Object.defineProperty(env, 'UTS_FEED', { configurable: true, value: fixture.feed });
      const userId = 'user-uts-feed-down-at-connect';
      const token = await fixture.mint({
        aud: 'event-service',
        scope: 'event-service:events.subscribe',
        sub: userId,
      });
      selectAccountRows.mockResolvedValueOnce([
        {
          api_token_pepper: null,
          blocked_at: null,
          blocked_reason: null,
          device_session_active: true,
        },
      ]);
      const post = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(post.status).toBe(200);
      const { ticket } = await post.json<{ ticket: string }>();

      fixture.setAvailable(false);
      const res = await connect(ticket);
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
    } finally {
      if (feed === undefined) Reflect.deleteProperty(env, 'UTS_FEED');
      else Object.defineProperty(env, 'UTS_FEED', feed);
    }
  });

  it('emits bounded info refusal records for every /connect refusal', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const toRecord = (value: unknown): Record<string, unknown> | null => {
      let parsed = value;
      if (typeof parsed === 'string') {
        try {
          parsed = JSON.parse(parsed);
        } catch {
          return null;
        }
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const record = parsed as Record<string, unknown>;
      const fields = record.fields;
      if (fields !== null && typeof fields === 'object' && !Array.isArray(fields)) {
        return { ...record, ...(fields as Record<string, unknown>) };
      }
      return record;
    };
    const records = () =>
      [...info.mock.calls, ...log.mock.calls]
        .flatMap(call => {
          const record = toRecord(call[0]);
          if (record !== null) return [record];
          if (typeof call[0] === 'string' && call[1] !== undefined) {
            const fields = toRecord(call[1]);
            return fields === null ? [] : [{ message: call[0], ...fields }];
          }
          return [];
        })
        .filter(line => line.route === '/connect');
    const expectRefusal = async (response: Response, status: number, reason: string) => {
      expect(response.status).toBe(status);
      expect(records()).toContainEqual(
        expect.objectContaining({ route: '/connect', status, reason })
      );
    };
    const fixture = await createUtsFixture('production');
    const feed = Object.getOwnPropertyDescriptor(env, 'UTS_FEED');
    try {
      const querySecret = 'synthetic-refusal-query-secret';
      await expectRefusal(
        await SELF.fetch(`https://events.test/connect?ticket=${querySecret}`, {
          headers: { Authorization: 'Bearer synthetic-refusal-auth-secret' },
        }),
        426,
        'expected_websocket_upgrade'
      );
      await expectRefusal(
        await SELF.fetch('https://events.test/connect', {
          headers: { Upgrade: 'websocket' },
        }),
        401,
        'missing_ticket'
      );

      const expired = await storeTicket({
        userId: 'user-connect-refusal-expired',
        expiresAt: Date.now() - 1,
      });
      await expectRefusal(await connect(expired.ticket), 401, 'invalid_ticket');

      const now = Math.floor(Date.now() / 1000);
      const invalidUts = await storeTicket({
        userId: 'user-connect-refusal-uts',
        expiresAt: Date.now() + 30_000,
        utsSession: {
          sub: 'user-connect-refusal-uts',
          sid: crypto.randomUUID(),
          issuedAt: now,
          expiresAt: now + 600,
        },
      });
      const parsedInvalidUts = parseConnectionTicket(invalidUts.ticket);
      const namespace = ticketNamespace();
      const realGet = namespace.get.bind(namespace);
      const getSpy = vi.spyOn(namespace, 'get').mockImplementation((id, options) =>
        parsedInvalidUts !== null && id.toString() === parsedInvalidUts.objectId
          ? ({
              consume: async () => ({
                userId: 'user-connect-refusal-uts',
                utsSession: {
                  sub: 'user-connect-refusal-other',
                  sid: crypto.randomUUID(),
                  issuedAt: now,
                  expiresAt: now + 600,
                },
              }),
            } as unknown as DurableObjectStub<ConnectionTicketDO>)
          : realGet(id, options)
      );
      try {
        await expectRefusal(await connect(invalidUts.ticket), 401, 'invalid_uts_session');
      } finally {
        getSpy.mockRestore();
      }

      Object.defineProperty(env, 'UTS_FEED', { configurable: true, value: fixture.feed });
      const userId = 'user-connect-refusal-revoked';
      const sid = crypto.randomUUID();
      const token = await fixture.mint({
        aud: 'event-service',
        scope: 'event-service:events.subscribe',
        sub: userId,
        sid,
      });
      const post = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(post.status).toBe(200);
      const { ticket } = await post.json<{ ticket: string }>();

      fixture.setHeadAgeSeconds(0);
      await fixture.setRevokedSessions([sid]);
      // A fresh binding gives the Worker a cold verifier that bootstraps the revoked list.
      Object.defineProperty(env, 'UTS_FEED', { configurable: true, value: { ...fixture.feed } });
      const owner = await fixture.mint({
        aud: 'event-service',
        scope: 'event-service:events.subscribe',
        sub: 'user-connect-refusal-revoked-warm',
      });
      const warm = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${owner}` },
      });
      expect(warm.status).toBe(200);
      await expectRefusal(await connect(ticket), 401, 'uts_session_revoked');

      const refusalRecords = records();
      expect(refusalRecords.every(record => typeof record.reason === 'string')).toBe(true);
      const serialized = JSON.stringify(refusalRecords);
      for (const sensitive of [
        querySecret,
        'synthetic-refusal-auth-secret',
        expired.ticket,
        invalidUts.ticket,
        ticket,
        token,
        userId,
        'user-connect-refusal',
      ]) {
        expect(serialized).not.toContain(sensitive);
      }
      expect(serialized).not.toContain('?');
      expect(serialized).not.toContain('Authorization');
    } finally {
      info.mockRestore();
      log.mockRestore();
      if (feed === undefined) Reflect.deleteProperty(env, 'UTS_FEED');
      else Object.defineProperty(env, 'UTS_FEED', feed);
    }
  });

  it('rejects invalid tickets', async () => {
    const res = await connect('not-a-real-ticket');

    expect(res.status).toBe(401);
  });

  it('rejects a forged 64-hex ticket without touching ConnectionTicketDO', async () => {
    const namespace = ticketNamespace();
    const idFromString = vi.spyOn(namespace, 'idFromString');
    const get = vi.spyOn(namespace, 'get');
    const expiresHex = (Date.now() + 30_000).toString(16);
    const forged = `${'a'.repeat(64)}_${expiresHex}_${'b'.repeat(64)}.${crypto.randomUUID()}`;
    try {
      const res = await connect(forged);

      expect(res.status).toBe(401);
      expect(idFromString).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    } finally {
      idFromString.mockRestore();
      get.mockRestore();
    }
  });

  it('rejects stale tickets', async () => {
    const { ticket } = await storeTicket({
      userId: 'user-ticket-stale',
      expiresAt: Date.now() - 1,
    });

    const res = await connect(ticket);

    expect(res.status).toBe(401);
  });

  it('rejects a ticket whose secret does not match, and burns it', async () => {
    const { ticket } = await storeTicket({
      userId: 'user-ticket-wrong-secret',
      expiresAt: Date.now() + 30_000,
    });
    const [prefix] = ticket.split('.');

    const forged = await connect(`${prefix}.${crypto.randomUUID()}`);
    expect(forged.status).toBe(401);

    const genuine = await connect(ticket);
    expect(genuine.status).toBe(401);
  });

  it('deletes ticket storage and alarm after a successful consume', async () => {
    const expiresAt = Date.now() + 30_000;
    const { stub, secret } = await storeTicket({
      userId: 'user-ticket-consume-cleanup',
      expiresAt,
    });
    await expect(
      runInDurableObject(stub, async (_instance: ConnectionTicketDO, state) => ({
        ticket: await state.storage.get('ticket'),
        alarm: await state.storage.getAlarm(),
      }))
    ).resolves.toEqual({
      ticket: { userId: 'user-ticket-consume-cleanup', secret, expiresAt },
      alarm: expiresAt,
    });
    await runInDurableObject(stub, async (_instance: ConnectionTicketDO, state) => {
      await state.storage.put('sentinel', 'deleteAll must remove this too');
    });

    await expect(stub.consume(secret)).resolves.toEqual({ userId: 'user-ticket-consume-cleanup' });

    await expect(ticketStorage(stub)).resolves.toEqual({
      ticket: undefined,
      sentinel: undefined,
      alarm: null,
      keys: [],
    });
  });

  it('clears every key when a wrong secret burns the ticket', async () => {
    const { stub, secret } = await storeTicket({
      userId: 'user-ticket-wrong-secret-cleanup',
      expiresAt: Date.now() + 30_000,
    });
    await runInDurableObject(stub, async (_instance: ConnectionTicketDO, state) => {
      await state.storage.put('sentinel', 'deleteAll must remove this too');
    });

    await expect(stub.consume(`${secret}-forged`)).resolves.toBeNull();

    await expect(ticketStorage(stub)).resolves.toEqual({
      ticket: undefined,
      sentinel: undefined,
      alarm: null,
      keys: [],
    });
  });

  it('clears every key when an expired ticket is consumed', async () => {
    const { stub, secret } = await storeTicket({
      userId: 'user-ticket-expired-consume-cleanup',
      expiresAt: Date.now() + 30_000,
    });
    await runInDurableObject(stub, async (_instance: ConnectionTicketDO, state) => {
      await state.storage.put('sentinel', 'deleteAll must remove this too');
      await state.storage.put('ticket', {
        userId: 'user-ticket-expired-consume-cleanup',
        secret,
        expiresAt: Date.now() - 1,
      });
    });

    await expect(stub.consume(secret)).resolves.toBeNull();

    await expect(ticketStorage(stub)).resolves.toEqual({
      ticket: undefined,
      sentinel: undefined,
      alarm: null,
      keys: [],
    });
  });

  it('deletes unconsumed expired ticket storage when the alarm runs', async () => {
    const { stub, secret } = await storeTicket({
      userId: 'user-ticket-alarm-cleanup',
      expiresAt: Date.now() + 30_000,
    });
    await runInDurableObject(stub, async (_instance: ConnectionTicketDO, state) => {
      await state.storage.put('sentinel', 'deleteAll must remove this too');
      await state.storage.put('ticket', {
        userId: 'user-ticket-alarm-cleanup',
        secret,
        expiresAt: Date.now() - 1,
      });
    });

    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);

    await expect(ticketStorage(stub)).resolves.toEqual({
      ticket: undefined,
      sentinel: undefined,
      alarm: null,
      keys: [],
    });
  });

  it('issues mint storage writes in the same turn so the runtime coalesces them', async () => {
    const stub = ticketNamespace().get(ticketNamespace().newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      const order: string[] = [];
      const putPending = Promise.withResolvers<void>();
      const put = vi.spyOn(state.storage, 'put').mockImplementation(async () => {
        order.push('put');
        await putPending.promise;
      });
      const setAlarm = vi.spyOn(state.storage, 'setAlarm').mockImplementation(async () => {
        order.push('setAlarm');
      });
      try {
        const minting = instance.mint({
          userId: 'user-ticket-mint-coalesce',
          secret: crypto.randomUUID(),
          expiresAt: Date.now() + 30_000,
        });
        await Promise.resolve();
        expect(order).toEqual(['put', 'setAlarm']);
        putPending.resolve();
        await minting;
      } finally {
        putPending.resolve();
        put.mockRestore();
        setAlarm.mockRestore();
      }
    });
  });

  it('consumes a ticket in a transaction with coalesced cleanup', async () => {
    const stub = ticketNamespace().get(ticketNamespace().newUniqueId());
    const secret = crypto.randomUUID();
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.put('ticket', {
        userId: 'user-ticket-consume-writes',
        secret,
        expiresAt: Date.now() + 30_000,
      });
      const order: string[] = [];
      const alarmStarted = Promise.withResolvers<void>();
      const alarmPending = Promise.withResolvers<void>();
      const transaction = vi.spyOn(state.storage, 'transaction');
      const del = vi.spyOn(state.storage, 'delete');
      const deleteAlarm = vi.spyOn(state.storage, 'deleteAlarm').mockImplementation(async () => {
        order.push('deleteAlarm');
        alarmStarted.resolve();
        await alarmPending.promise;
      });
      const deleteAll = vi.spyOn(state.storage, 'deleteAll').mockImplementation(async () => {
        order.push('deleteAll');
      });
      try {
        const consuming = instance.consume(secret);
        await alarmStarted.promise;
        expect(order).toEqual(['deleteAlarm', 'deleteAll']);
        alarmPending.resolve();
        await expect(consuming).resolves.toEqual({ userId: 'user-ticket-consume-writes' });
        expect(transaction).toHaveBeenCalledTimes(1);
        expect(del).not.toHaveBeenCalled();
      } finally {
        alarmPending.resolve();
        transaction.mockRestore();
        del.mockRestore();
        deleteAlarm.mockRestore();
        deleteAll.mockRestore();
      }
    });
  });

  it('clears expired ticket storage on alarm without a redundant deleteAlarm', async () => {
    const stub = ticketNamespace().get(ticketNamespace().newUniqueId());
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.put('ticket', {
        userId: 'user-ticket-alarm-writes',
        secret: crypto.randomUUID(),
        expiresAt: Date.now() - 1,
      });
      const deleteAlarm = vi.spyOn(state.storage, 'deleteAlarm');
      const deleteAll = vi.spyOn(state.storage, 'deleteAll');
      try {
        await instance.alarm();
        expect(deleteAll).toHaveBeenCalledTimes(1);
        expect(deleteAlarm).not.toHaveBeenCalled();
      } finally {
        deleteAlarm.mockRestore();
        deleteAll.mockRestore();
      }
    });
  });

  it('returns a ticket payload to at most one concurrent consumer', async () => {
    const { stub, secret } = await storeTicket({
      userId: 'user-ticket-concurrent-consume',
      expiresAt: Date.now() + 30_000,
    });

    const results = await Promise.all([stub.consume(secret), stub.consume(secret)]);

    expect(results).toContainEqual({ userId: 'user-ticket-concurrent-consume' });
    expect(results.filter(result => result === null)).toHaveLength(1);
    await expect(ticketStorage(stub)).resolves.toEqual({
      ticket: undefined,
      sentinel: undefined,
      alarm: null,
      keys: [],
    });
  });

  it('keeps the mint budget strictly below the client control-plane deadline', () => {
    expect(TICKET_MINT_BUDGET_MS).toBeGreaterThan(0);
    expect(TICKET_MINT_BUDGET_MS).toBeLessThan(CONTROL_PLANE_DEADLINE_MS);
    expect(resolveTicketMintBudgetMs(undefined)).toBe(TICKET_MINT_BUDGET_MS);
    expect(resolveTicketMintBudgetMs(String(TEST_TICKET_MINT_BUDGET_MS))).toBe(
      TEST_TICKET_MINT_BUDGET_MS
    );
    expect(resolveTicketMintBudgetMs('not-a-number')).toBe(TICKET_MINT_BUDGET_MS);
    expect(resolveTicketMintBudgetMs(String(CONTROL_PLANE_DEADLINE_MS))).toBe(
      TICKET_MINT_BUDGET_MS
    );
  });

  it('does not export the mint budget from the worker entry', async () => {
    // workerd treats every named export of the Worker entry as a Durable Object
    // or ExportedHandler. A number there fails boot with
    // "Incorrect type for map entry 'TICKET_MINT_BUDGET_MS'".
    const workerEntry = await import('../index');
    expect(workerEntry).not.toHaveProperty('TICKET_MINT_BUDGET_MS');
  });

  it('answers the retryable status when the platform drops the mint hop', async () => {
    // A cold unique object (the first use of every ticket id) can be answered
    // with a transient platform failure. The mint did not run, so a retry can
    // still succeed and the client's reconnect must not be told the mint is
    // broken.
    const namespace = ticketNamespace();
    const realGet = namespace.get.bind(namespace);
    const get = vi.spyOn(namespace, 'get').mockImplementation((id, options) =>
      id.name?.startsWith('ticket-shard-')
        ? ({
            mint: async () => {
              throw new Error('Durable Object is overloaded. Too much data queued.');
            },
          } as unknown as DurableObjectStub<ConnectionTicketDO>)
        : realGet(id, options)
    );
    const token = await chatToken('user-ticket-transient-mint');
    let res: Response;
    try {
      res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
    } finally {
      get.mockRestore();
    }

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({ error: 'Ticket mint failed' });
  });

  it('distinguishes a legacy auth dependency failure from a rejected mint without changing the response', async () => {
    const token = await chatToken('user-ticket-auth-failure');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const allocate = vi.spyOn(ticketNamespace(), 'idFromName');
    selectAccountRows.mockRejectedValueOnce(new Error('private account query detail'));
    try {
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(500);
      await expect(res.json()).resolves.toEqual({ error: 'Ticket mint failed' });
      expect(allocate).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('"outcome":"auth_failed","stage":"legacy_auth"')
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('private account query detail');
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'connect_ticket_error',
          receiver: 'event-service',
          stage: 'legacy_auth',
          errorClass: 'Error',
        })
      );
      expect(JSON.stringify(error.mock.calls)).not.toContain('private account query detail');
    } finally {
      allocate.mockRestore();
      error.mockRestore();
      log.mockRestore();
    }
  });

  it('attributes an unexpected rate-limiter failure before account lookup without changing the 500 response', async () => {
    const restoreLimiter = serveRateLimiter(
      vi.fn(async () => {
        throw new TypeError('private limiter detail');
      })
    );
    const token = await chatToken('user-ticket-rate-limiter-error');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const allocate = vi.spyOn(ticketNamespace(), 'idFromName');
    vi.mocked(getWorkerDb).mockClear();
    selectAccountRows.mockClear();
    try {
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(500);
      await expect(res.json()).resolves.toEqual({ error: 'Ticket mint failed' });
      expect(vi.mocked(getWorkerDb)).not.toHaveBeenCalled();
      expect(selectAccountRows).not.toHaveBeenCalled();
      expect(allocate).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('"outcome":"mint_rejected","stage":"rate_limit"')
      );
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'connect_ticket_error',
          receiver: 'event-service',
          stage: 'rate_limit',
          errorClass: 'TypeError',
        })
      );
      expect(JSON.stringify(error.mock.calls)).not.toContain('private limiter detail');
      expect(JSON.stringify(log.mock.calls)).not.toContain('private limiter detail');
    } finally {
      allocate.mockRestore();
      restoreLimiter();
      error.mockRestore();
      log.mockRestore();
    }
  });

  it.each([
    {
      name: 'direct query timeout',
      reason: 'account_query_timeout',
      makeError: () => new Error('Query read timeout'),
      secretMarker: 'Query read timeout',
    },
    {
      name: 'wrapped connect timeout',
      reason: 'account_connect_timeout',
      makeError: () =>
        new Error('private wrapped account detail', {
          cause: new Error('timeout exceeded when trying to connect'),
        }),
      secretMarker: 'private wrapped account detail',
    },
    {
      name: 'wrapped connection-terminated timeout',
      reason: 'account_connect_timeout',
      makeError: () =>
        new Error('private wrapped account detail', {
          cause: new Error('Connection terminated due to connection timeout'),
        }),
      secretMarker: 'private wrapped account detail',
    },
    {
      name: 'wrapped timeout expired',
      reason: 'account_connect_timeout',
      makeError: () =>
        new Error('private wrapped account detail', {
          cause: new Error('timeout expired'),
        }),
      secretMarker: 'private wrapped account detail',
    },
    {
      name: 'wrapped ETIMEDOUT',
      reason: 'account_connect_timeout',
      makeError: () =>
        new Error('private wrapped account detail', {
          cause: Object.assign(new Error('private socket detail'), { code: 'ETIMEDOUT' }),
        }),
      secretMarker: 'private socket detail',
    },
  ])(
    'answers retryable 503 for legacy account lookup $name',
    async ({ reason, makeError, secretMarker }) => {
      const token = await chatToken('user-ticket-account-timeout');
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const allocate = vi.spyOn(ticketNamespace(), 'idFromName');
      selectAccountRows.mockClear();
      selectAccountRows.mockRejectedValueOnce(makeError());
      try {
        const res = await SELF.fetch('https://events.test/connect-ticket', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.status).toBe(503);
        expect(res.headers.get('retry-after')).toBe('5');
        expect(res.headers.get('cache-control')).toBe('no-store');
        await expect(res.text()).resolves.toBe('{"error":"Ticket mint failed"}');
        expect(selectAccountRows).toHaveBeenCalledTimes(1);
        expect(allocate).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith(
          expect.stringContaining(
            `"outcome":"auth_unavailable","stage":"legacy_auth","reason":"${reason}"`
          )
        );
        expect(JSON.stringify(log.mock.calls)).not.toContain(secretMarker);
      } finally {
        allocate.mockRestore();
        log.mockRestore();
      }
    }
  );

  it('keeps an unknown legacy account lookup error at 500', async () => {
    const token = await chatToken('user-ticket-account-unknown-error');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const allocate = vi.spyOn(ticketNamespace(), 'idFromName');
    selectAccountRows.mockClear();
    selectAccountRows.mockRejectedValueOnce(
      new Error('relation "private_relation" does not exist')
    );
    try {
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(500);
      expect(res.headers.get('retry-after')).toBeNull();
      await expect(res.text()).resolves.toBe('{"error":"Ticket mint failed"}');
      expect(selectAccountRows).toHaveBeenCalledTimes(1);
      expect(allocate).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('"outcome":"auth_failed","stage":"legacy_auth"')
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('private_relation');
    } finally {
      allocate.mockRestore();
      log.mockRestore();
    }
  });

  it.each(['constructor', 'toString'])(
    'keeps a prototype-key account lookup error (%s) at 500',
    async message => {
      const token = await chatToken('user-ticket-account-prototype-key');
      const allocate = vi.spyOn(ticketNamespace(), 'idFromName');
      selectAccountRows.mockClear();
      selectAccountRows.mockRejectedValueOnce(new Error(message));
      try {
        const res = await SELF.fetch('https://events.test/connect-ticket', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.status).toBe(500);
        expect(res.headers.get('retry-after')).toBeNull();
        await expect(res.text()).resolves.toBe('{"error":"Ticket mint failed"}');
        expect(selectAccountRows).toHaveBeenCalledTimes(1);
        expect(allocate).not.toHaveBeenCalled();
      } finally {
        allocate.mockRestore();
      }
    }
  );

  it('answers 500 when the object itself rejects the mint', async () => {
    // The object answered, so the failure is not transient: reporting it as
    // retryable would hide a real defect behind an infinite reconnect loop.
    const namespace = ticketNamespace();
    const realGet = namespace.get.bind(namespace);
    const get = vi.spyOn(namespace, 'get').mockImplementation((id, options) =>
      id.name?.startsWith('ticket-shard-')
        ? ({
            mint: async () => {
              throw new Error('Connection ticket storage is corrupt');
            },
          } as unknown as DurableObjectStub<ConnectionTicketDO>)
        : realGet(id, options)
    );
    const token = await chatToken('user-ticket-rejected-mint');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let res: Response;
    try {
      res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('"outcome":"mint_rejected","stage":"do_mint"')
      );
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'connect_ticket_error',
          receiver: 'event-service',
          stage: 'do_mint',
          errorClass: 'Error',
        })
      );
      expect(JSON.stringify(error.mock.calls)).not.toContain(
        'Connection ticket storage is corrupt'
      );
    } finally {
      get.mockRestore();
      error.mockRestore();
      log.mockRestore();
    }

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: 'Ticket mint failed' });
  });

  it.each(['legacy_auth', 'do_mint'] as const)(
    'answers 503 when the ticket deadline expires in %s',
    async stage => {
      const released = Promise.withResolvers<void>();
      const namespace = ticketNamespace();
      const get = vi.spyOn(namespace, 'get');
      if (stage === 'legacy_auth') {
        serveBundle(() =>
          released.promise.then(() => ({ status: 'denied', reason: 'unknown_workload' }) as const)
        );
      } else {
        get.mockReturnValue({
          mint: () => released.promise,
        } as unknown as DurableObjectStub<ConnectionTicketDO>);
      }
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const token = await chatToken('user-ticket-stalled');
      const restoreBudget = serveMintBudgetMs(TEST_TICKET_MINT_BUDGET_MS);
      const startedAt = Date.now();

      try {
        const res = await SELF.fetch('https://events.test/connect-ticket', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
        });

        const elapsed = Date.now() - startedAt;
        expect(res.status).toBe(503);
        await expect(res.json()).resolves.toEqual({ error: 'Ticket mint failed' });
        expect(log).toHaveBeenCalledWith(
          expect.stringContaining(
            `"outcome":"timeout","stage":"${stage}","budget":"event_service_ticket_mint"`
          )
        );
        expect(elapsed).toBeGreaterThanOrEqual(TEST_TICKET_MINT_BUDGET_MS - 10);
        expect(elapsed).toBeLessThan(TICKET_MINT_BUDGET_MS);
      } finally {
        released.resolve();
        restoreBudget();
        get.mockRestore();
        error.mockRestore();
        log.mockRestore();
      }
    },
    20_000
  );

  it('allocates no ticket object when the signer bundle recovers after the deadline', async () => {
    // A cold isolate whose bundle read answers only after the (test-shortened) mint budget: the route
    // answers its retryable 503 at the deadline, and the late recovery must not go on to
    // allocate a ticket object for a ticket nobody receives.
    const released = Promise.withResolvers<void>();
    serveBundle(() =>
      released.promise.then(
        () =>
          ({
            status: 'ok',
            workload: 'event-service',
            environment: 'production',
            etag: '"0123456789abcdef"',
            stale: false,
            fetchedAt: '2026-11-27T00:00:00.000Z',
            secrets: { NEXTAUTH_SECRET: { value: TEST_JWT_SECRET, version: 1 } },
            missing: [],
          }) as const
      )
    );
    const allocate = vi.spyOn(ticketNamespace(), 'idFromName');
    const limit = vi.fn(async () => ({ success: true }));
    const restoreLimiter = serveRateLimiter(limit);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const token = await chatToken('user-ticket-late-recovery');
    const restoreBudget = serveMintBudgetMs(TEST_TICKET_MINT_BUDGET_MS);
    vi.mocked(getWorkerDb).mockClear();
    selectAccountRows.mockClear();
    try {
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(503);
      await expect(res.json()).resolves.toEqual({ error: 'Ticket mint failed' });

      released.resolve();
      // Give the still-running request work time to finish authentication and (without the
      // deadline guard) allocate its ticket object.
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(limit).not.toHaveBeenCalled();
      expect(vi.mocked(getWorkerDb)).not.toHaveBeenCalled();
      expect(selectAccountRows).not.toHaveBeenCalled();
      expect(allocate).not.toHaveBeenCalled();
    } finally {
      released.resolve();
      restoreBudget();
      restoreLimiter();
      allocate.mockRestore();
      error.mockRestore();
      log.mockRestore();
    }
  }, 20_000);

  it('does not start account lookup when the deadline expires while the rate limiter is in flight', async () => {
    const released = Promise.withResolvers<{ success: boolean }>();
    const limit = vi.fn(() => released.promise);
    const restoreLimiter = serveRateLimiter(limit);
    const allocate = vi.spyOn(ticketNamespace(), 'idFromName');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const token = await chatToken('user-ticket-rate-limit-stalled');
    const restoreBudget = serveMintBudgetMs(TEST_TICKET_MINT_BUDGET_MS);
    vi.mocked(getWorkerDb).mockClear();
    selectAccountRows.mockClear();
    try {
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(503);
      await expect(res.json()).resolves.toEqual({ error: 'Ticket mint failed' });
      expect(limit).toHaveBeenCalledExactlyOnceWith({ key: 'user-ticket-rate-limit-stalled' });
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('"outcome":"timeout","stage":"rate_limit"')
      );

      released.resolve({ success: true });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(vi.mocked(getWorkerDb)).not.toHaveBeenCalled();
      expect(selectAccountRows).not.toHaveBeenCalled();
      expect(allocate).not.toHaveBeenCalled();
    } finally {
      released.resolve({ success: true });
      restoreBudget();
      restoreLimiter();
      allocate.mockRestore();
      error.mockRestore();
      log.mockRestore();
    }
  }, 20_000);

  it('answers 503 when the legacy signer read is transiently unavailable', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    readBundle.mockResolvedValueOnce({
      status: 'ok',
      workload: 'event-service',
      environment: 'production',
      etag: '"0123456789abcdef"',
      stale: true,
      fetchedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
      secrets: { NEXTAUTH_SECRET: { value: TEST_JWT_SECRET, version: 1 } },
      missing: [],
    });
    const token = await chatToken('user-ticket-transient-sts');
    try {
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(503);
      await expect(res.json()).resolves.toEqual({ error: 'Ticket mint failed' });
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('"outcome":"auth_unavailable","stage":"legacy_auth"')
      );
    } finally {
      error.mockRestore();
      log.mockRestore();
    }
  });

  it('answers 500 when the legacy signer read is permanently denied', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    readBundle.mockResolvedValueOnce({ status: 'denied', reason: 'unknown_workload' });
    const token = await chatToken('user-ticket-denied-sts');
    try {
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(500);
      await expect(res.json()).resolves.toEqual({ error: 'Ticket mint failed' });
    } finally {
      error.mockRestore();
    }
  });

  it('answers 503 with Retry-After and a sanitized reason when the mint throws an internal reference error', async () => {
    const namespace = ticketNamespace();
    const realGet = namespace.get.bind(namespace);
    const reference = 'reference-that-must-not-be-logged';
    const get = vi.spyOn(namespace, 'get').mockImplementation((id, options) =>
      id.name?.startsWith('ticket-shard-')
        ? ({
            mint: async () => {
              throw new Error(`internal error; reference = ${reference}`);
            },
          } as unknown as DurableObjectStub<ConnectionTicketDO>)
        : realGet(id, options)
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const token = await chatToken('user-ticket-internal-error');
    try {
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(503);
      expect(res.headers.get('Retry-After')).toBe('5');
      await expect(res.json()).resolves.toEqual({ error: 'Ticket mint failed' });
      const durations = log.mock.calls
        .map(call => call[0])
        .filter((line): line is string => typeof line === 'string')
        .flatMap(line => {
          try {
            return [JSON.parse(line) as Record<string, unknown>];
          } catch {
            return [];
          }
        })
        .filter(line => line.route === '/connect-ticket');
      expect(durations).toEqual([
        expect.objectContaining({
          status: 503,
          outcome: 'mint_unavailable',
          stage: 'do_mint',
          reason: 'do_internal_error',
        }),
      ]);
      const serialized = JSON.stringify(log.mock.calls);
      expect(serialized).not.toContain(reference);
      expect(serialized).not.toContain(token);
      expect(serialized).not.toContain('user-ticket-internal-error');
    } finally {
      get.mockRestore();
      log.mockRestore();
    }
  });

  it('prefers deadline_exceeded when a mint failure also carries a documented overload message', async () => {
    const namespace = ticketNamespace();
    const realGet = namespace.get.bind(namespace);
    const get = vi.spyOn(namespace, 'get').mockImplementation((id, options) =>
      id.name?.startsWith('ticket-shard-')
        ? ({
            mint: async () => {
              throw Object.assign(
                new Error('Durable Object is overloaded. Too much data queued.'),
                { name: 'TimeoutError' }
              );
            },
          } as unknown as DurableObjectStub<ConnectionTicketDO>)
        : realGet(id, options)
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const token = await chatToken('user-ticket-overload-deadline');
    try {
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(503);
      const durations = log.mock.calls
        .map(call => call[0])
        .filter((line): line is string => typeof line === 'string')
        .flatMap(line => {
          try {
            return [JSON.parse(line) as Record<string, unknown>];
          } catch {
            return [];
          }
        })
        .filter(line => line.route === '/connect-ticket');
      expect(durations).toEqual([
        expect.objectContaining({
          status: 503,
          outcome: 'mint_unavailable',
          stage: 'do_mint',
          reason: 'deadline_exceeded',
        }),
      ]);
    } finally {
      get.mockRestore();
      log.mockRestore();
    }
  });

  it('answers 503 with Retry-After when ticket consume throws an internal reference error', async () => {
    const { ticket } = await storeTicket({
      userId: 'user-ticket-consume-internal-error',
      expiresAt: Date.now() + 30_000,
    });
    const reference = 'ticket-reference-that-must-not-be-logged';
    const get = vi.spyOn(ticketNamespace(), 'get').mockReturnValue({
      consume: async () => {
        throw new Error(`internal error; reference = ${reference}`);
      },
    } as unknown as DurableObjectStub<ConnectionTicketDO>);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const res = await connect(ticket);

      expect(res.status).toBe(503);
      expect(res.headers.get('Retry-After')).toBe('5');
      await expect(res.json()).resolves.toEqual({ error: 'Service temporarily unavailable' });
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'ticket_do_unavailable',
          receiver: 'event-service',
          stage: 'ticket_consume',
          reason: 'do_internal_error',
        })
      );
      expect(JSON.stringify(error.mock.calls)).not.toContain(reference);
    } finally {
      get.mockRestore();
      error.mockRestore();
    }
  });

  it('answers 503 with Retry-After when USER_SESSION_DO.fetch throws an internal reference error', async () => {
    const namespace = env.USER_SESSION_DO;
    const reference = 'session-reference-that-must-not-be-logged';
    const get = vi.spyOn(namespace, 'get').mockReturnValue({
      fetch: async () => {
        throw new Error(`internal error; reference = ${reference}`);
      },
    } as unknown as DurableObjectStub<UserSessionDO>);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { ticket } = await storeTicket({
        userId: 'user-ticket-transient-do-internal-error',
        expiresAt: Date.now() + 30_000,
      });

      const res = await connect(ticket);

      expect(res.status).toBe(503);
      expect(res.headers.get('Retry-After')).toBe('5');
      await expect(res.json()).resolves.toEqual({ error: 'Service temporarily unavailable' });
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'session_do_unavailable',
          receiver: 'event-service',
          stage: 'ticket_redeem',
          errorClass: 'Error',
        })
      );
      expect(JSON.stringify(error.mock.calls)).not.toContain(reference);
    } finally {
      error.mockRestore();
      get.mockRestore();
    }
  });

  it('answers 503 when USER_SESSION_DO.fetch fails transiently', async () => {
    const namespace = env.USER_SESSION_DO;
    const get = vi.spyOn(namespace, 'get').mockReturnValue({
      fetch: async () => {
        throw new Error('Durable Object is overloaded. Too much data queued.');
      },
    } as unknown as ReturnType<typeof namespace.get>);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { ticket } = await storeTicket({
        userId: 'user-ticket-transient-do',
        expiresAt: Date.now() + 30_000,
      });

      const res = await connect(ticket);
      expect(res.status).toBe(503);
      await expect(res.json()).resolves.toEqual({ error: 'Service temporarily unavailable' });
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'session_do_unavailable',
          receiver: 'event-service',
          stage: 'ticket_redeem',
          errorClass: 'Error',
        })
      );
      expect(JSON.stringify(error.mock.calls)).not.toContain('user-ticket-transient-do');
    } finally {
      error.mockRestore();
      get.mockRestore();
    }
  });

  it('answers 500 when USER_SESSION_DO.fetch fails non-transiently', async () => {
    const namespace = env.USER_SESSION_DO;
    const get = vi.spyOn(namespace, 'get').mockReturnValue({
      fetch: async () => {
        throw new Error('Session storage is corrupt');
      },
    } as unknown as ReturnType<typeof namespace.get>);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { ticket } = await storeTicket({
        userId: 'user-ticket-rejected-do',
        expiresAt: Date.now() + 30_000,
      });

      const res = await connect(ticket);
      expect(res.status).toBe(500);
      await expect(res.json()).resolves.toEqual({ error: 'Internal server error' });
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'unhandled_request_error',
          method: 'GET',
          route: '/connect',
          errorClass: 'Error',
        })
      );
      expect(JSON.stringify(error.mock.calls)).not.toContain('Session storage is corrupt');
    } finally {
      error.mockRestore();
      get.mockRestore();
    }
  });

  it('returns a refused bearer response unchanged and logs its status once', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const token = `kilo_pat_${'A'.repeat(49)}`;

    try {
      const res = await SELF.fetch('https://events.test/connect-ticket', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toContain('Bearer');
      await expect(res.json()).resolves.toEqual({ error: 'invalid_token' });
      const durations = log.mock.calls
        .map(call => call[0])
        .filter((line): line is string => typeof line === 'string')
        .flatMap(line => {
          try {
            return [JSON.parse(line) as Record<string, unknown>];
          } catch {
            return [];
          }
        })
        .filter(line => line.route === '/connect-ticket');
      expect(durations).toEqual([
        expect.objectContaining({
          route: '/connect-ticket',
          method: 'POST',
          status: res.status,
          outcome: 'refused',
          stage: 'bearer_gate',
        }),
      ]);
      expect(Object.keys(durations[0]!).sort()).toEqual([
        'durationMs',
        'method',
        'outcome',
        'route',
        'stage',
        'status',
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('emits one allow-listed duration line per mint, stripped of query and identity', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const token = await chatToken('user-ticket-duration');

    const res = await SELF.fetch(
      'https://events.test/connect-ticket?token=super-secret&userId=should-not-be-logged',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      }
    );

    expect(res.status).toBe(200);
    const durations = log.mock.calls
      .map(call => call[0])
      .filter((line): line is string => typeof line === 'string')
      .flatMap(line => {
        try {
          return [JSON.parse(line) as Record<string, unknown>];
        } catch {
          return [];
        }
      })
      .filter(line => line.route === '/connect-ticket');

    expect(durations).toHaveLength(1);
    const [duration] = durations;
    expect(duration).toMatchObject({
      route: '/connect-ticket',
      method: 'POST',
      status: 200,
      outcome: 'ok',
    });
    expect(typeof duration.durationMs).toBe('number');
    // The allow-list is exhaustive: no query string, no Authorization header,
    // no token, no user id, no body.
    expect(Object.keys(duration).sort()).toEqual([
      'durationMs',
      'method',
      'outcome',
      'route',
      'status',
    ]);
    const serialized = JSON.stringify(duration);
    expect(serialized).not.toContain('?');
    expect(serialized).not.toContain('super-secret');
    expect(serialized).not.toContain('should-not-be-logged');
    expect(serialized).not.toContain(token);
    expect(duration).not.toHaveProperty('userId');
  });
});
