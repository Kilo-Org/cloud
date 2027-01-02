import { Hono, type Context } from 'hono';
import { decodeJwt } from 'jose';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { orgMembershipRevocationKey } from '@kilocode/uts-contracts';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import type * as OrganizationMembership from '@kilocode/worker-utils/organization-membership';
import type * as OrganizationSso from '@kilocode/worker-utils/organization-sso';
import { createUtsFixture, type FixtureClaims } from '@kilocode/worker-uts-auth/testing';
import type * as UtsAuth from '@kilocode/worker-uts-auth';
import type { HonoContext } from '../hono-context.js';
import type { Env } from '../types.js';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({ findKiloUserPepper: vi.fn() }));

const checkTokenRecord = vi.hoisted(() => vi.fn());
vi.mock('@kilocode/worker-uts-auth', async importOriginal => {
  const actual = await importOriginal<typeof UtsAuth>();
  return {
    ...actual,
    createUtsUserGate: <Route extends string>(
      config: UtsAuth.UtsUserGateConfig<Route>
    ): UtsAuth.UtsUserGate<Route> => {
      const gate = actual.createUtsUserGate(config);
      return {
        ...gate,
        async checkTokenRecord(...checkArgs) {
          checkTokenRecord();
          return await gate.checkTokenRecord(...checkArgs);
        },
      };
    },
  };
});

const admitsInteractiveOrganizationCredential = vi.hoisted(() => vi.fn());
const readInteractiveOrganizationAccess = vi.hoisted(() => vi.fn());
vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSso>()),
  admitsInteractiveOrganizationCredential,
  readInteractiveOrganizationAccess,
}));
const hasEffectiveOrganizationAccess = vi.hoisted(() => vi.fn());
vi.mock('@kilocode/worker-utils/organization-membership', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationMembership>()),
  hasEffectiveOrganizationAccess,
}));

const getWorkerDb = vi.hoisted(() => vi.fn(() => ({})));
vi.mock('@kilocode/db/client', () => ({ getWorkerDb }));

const mockLogger = vi.hoisted(() => {
  const logger = {
    warn: vi.fn(),
    withFields: vi.fn(),
    withTags: vi.fn(),
  };
  logger.withFields.mockReturnValue(logger);
  logger.withTags.mockReturnValue(logger);
  return logger;
});
vi.mock('../logger.js', () => ({ logger: mockLogger }));

const { clearHostedCliAuthCaches, hostedCliAuth } = await import('./hosted-cli-auth.js');

const fixture = createUtsFixture();
const userId = 'user-hosted-cli-auth';
const organizationId = '11111111-1111-4111-8111-111111111111';

const mint = async (overrides: Partial<FixtureClaims> = {}) =>
  (await fixture).mint({
    aud: 'cloud-agent-next',
    scope: 'cloud-agent-next:sessions.read',
    sub: userId,
    client_id: 'kilo-cli',
    ...overrides,
  });

function concurrencyBarrier(parties: number) {
  let arrivals = 0;
  let releaseAll!: () => void;
  let fail!: (error: Error) => void;
  const released = new Promise<void>((resolve, reject) => {
    releaseAll = resolve;
    fail = reject;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  return async function enter<T>(value: T): Promise<T> {
    if (arrivals++ === 0) {
      // Start the failsafe on first arrival so fixture setup and JWT verification cannot consume
      // it; concurrent lookups all enter before the event loop reaches this timer.
      timer = setTimeout(() => {
        fail(new Error('hosted CLI auth lookups were not dispatched concurrently'));
      }, 100);
    }
    if (arrivals === parties) {
      clearTimeout(timer);
      releaseAll();
    }
    await released;
    return value;
  };
}

async function harness(secretGet: () => Promise<string>) {
  const app = new Hono<HonoContext>();
  let lastMintedToken: string | undefined;
  app.get('/trpc/*', async c => {
    const hosted = await hostedCliAuth(c, new URL(c.req.url));
    if (!hosted) return c.text('not found', 404);
    if (hosted instanceof Response) return hosted;
    lastMintedToken = hosted.token;
    return Response.json({ userId: hosted.userId, tenant: hosted.tenant });
  });
  const env = {
    NEXTAUTH_SECRET: { get: secretGet },
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
    ENVIRONMENT: 'development',
    UTS_FEED: (await fixture).feed,
  } as unknown as Env;
  const call = (token: string, org?: string) =>
    app.request(
      '/trpc/listHostedWorkspaces',
      {
        headers: {
          authorization: `Bearer ${token}`,
          ...(org === undefined ? {} : { 'x-kilocode-organizationid': org }),
        },
      },
      env
    );
  return { call, mintedToken: () => lastMintedToken };
}

async function openStream(
  options: {
    path?: string;
    org?: string;
    claims?: Partial<FixtureClaims>;
    frames?: readonly string[];
  } = {}
) {
  const { path = '/kilo/event', org, claims = {}, frames = ['data: connected\n\n'] } = options;
  const token = await mint({
    sid: crypto.randomUUID(),
    ...(org === undefined ? {} : { org }),
    ...claims,
  });
  const cancelled = vi.fn();
  const encoder = new TextEncoder();
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
    },
    cancel: cancelled,
  });
  const app = new Hono<HonoContext>();
  const handler = async (c: Context<HonoContext>) => {
    const hosted = await hostedCliAuth(c, new URL(c.req.url));
    if (!hosted) return c.text('not found', 404);
    if (hosted instanceof Response) return hosted;
    if (!hosted.bindStream) return c.text('not a stream', 500);
    return hosted.bindStream(
      new Response(upstream, { headers: { 'Content-Type': 'text/event-stream' } })
    );
  };
  app.get('/kilo/event', handler);
  app.get('/kilo/cloud-agent/event', handler);
  const response = await app.request(
    path,
    {
      headers: {
        authorization: `Bearer ${token}`,
        ...(org === undefined ? {} : { 'x-kilocode-organizationid': org }),
      },
    },
    {
      NEXTAUTH_SECRET: { get: async () => 'synthetic-secret' },
      HYPERDRIVE: { connectionString: 'postgres://fixture' },
      ENVIRONMENT: 'development',
      UTS_FEED: (await fixture).feed,
    } as unknown as Env
  );
  return { response, cancelled, reader: response.body?.getReader() };
}

function advanceClock(start: number, delta: number) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start + delta);
}

describe('hostedCliAuth', () => {
  beforeEach(() => {
    clearHostedCliAuthCaches();
    vi.clearAllMocks();
    getWorkerDb.mockReset().mockReturnValue({});
    vi.mocked(findKiloUserPepper).mockReset().mockResolvedValue({ pepper: null, blocked: false });
    admitsInteractiveOrganizationCredential.mockReset().mockResolvedValue(true);
    readInteractiveOrganizationAccess.mockReset().mockResolvedValue('admitted');
    hasEffectiveOrganizationAccess.mockReset().mockResolvedValue(true);
  });

  it('dispatches the pepper, org access, and secret lookups concurrently', async () => {
    const barrier = concurrencyBarrier(3);
    vi.mocked(findKiloUserPepper).mockImplementation(() =>
      barrier({ pepper: null, blocked: false })
    );
    readInteractiveOrganizationAccess.mockImplementation(() => barrier('admitted'));
    const secretGet = vi.fn(() => barrier('synthetic-secret'));
    const { call } = await harness(secretGet);

    const response = await call(await mint({ org: organizationId }), organizationId);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      userId,
      tenant: { organizationId },
    });
    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(getWorkerDb).toHaveBeenCalledOnce();
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledOnce();
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
    expect(secretGet).toHaveBeenCalledOnce();
  });

  it('overlaps personal pepper and secret lookups without constructing an SSO database client', async () => {
    const barrier = concurrencyBarrier(2);
    vi.mocked(findKiloUserPepper).mockImplementation(() =>
      barrier({ pepper: null, blocked: false })
    );
    const secretGet = vi.fn(() => barrier('synthetic-secret'));
    const { call } = await harness(secretGet);

    const response = await call(await mint());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      userId,
      tenant: { organizationId: null },
    });
    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(secretGet).toHaveBeenCalledOnce();
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
  });

  it('maps a synchronous organization database client failure to organization_access_unavailable', async () => {
    getWorkerDb.mockImplementationOnce(() => {
      throw new Error('database unavailable');
    });
    const secretGet = vi.fn(async () => 'synthetic-secret');
    const { call } = await harness(secretGet);

    const response = await call(await mint({ org: organizationId }), organizationId);

    expect(response.status).toBe(503);
    expect(await response.text()).toBe(
      'Hosted authentication is temporarily unavailable; retry the operation'
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
    expect(secretGet).toHaveBeenCalledOnce();
    expect(mockLogger.withFields).toHaveBeenCalledWith({
      event: 'cloud_agent_next_hosted_cli_auth_failed',
      reason: 'organization_access_unavailable',
    });
  });

  it('keeps the account failure ahead of simultaneous organization and secret rejections', async () => {
    vi.mocked(findKiloUserPepper).mockImplementation(() => {
      throw new Error('pepper lookup failed');
    });
    readInteractiveOrganizationAccess.mockRejectedValue(new Error('organization lookup failed'));
    const secretGet = vi.fn(async () => {
      throw new Error('secret read failed');
    });
    const { call } = await harness(secretGet);

    const response = await call(await mint({ org: organizationId }), organizationId);

    expect(response.status).toBe(503);
    expect(await response.text()).toBe(
      'Hosted authentication is temporarily unavailable; retry the operation'
    );
    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledOnce();
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
    expect(secretGet).toHaveBeenCalledOnce();
    expect(mockLogger.withFields).toHaveBeenCalledWith({
      event: 'cloud_agent_next_hosted_cli_auth_failed',
      reason: 'credential_exchange_failed',
    });
  });

  it('refuses a non-stream interactive organization request whose membership or SSO is denied', async () => {
    readInteractiveOrganizationAccess.mockResolvedValue('not_member');
    const secretGet = vi.fn(async () => 'synthetic-secret');
    const { call } = await harness(secretGet);

    const response = await call(await mint({ org: organizationId }), organizationId);

    expect(response.status).toBe(403);
    expect(await response.text()).toBe('Credential does not permit this hosted operation');
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: userId,
      organizationId,
      amr: undefined,
      tokenOrganizationId: organizationId,
    });
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
    expect(hasEffectiveOrganizationAccess).not.toHaveBeenCalled();
  });

  it('preserves verified SSO organization provenance on the internal compatibility control token', async () => {
    const secretGet = vi.fn(async () => 'synthetic-secret');
    const { call, mintedToken } = await harness(secretGet);

    const response = await call(
      await mint({ org: organizationId, amr: ['sso'], sso_org: 'org_workos_hosted' }),
      organizationId
    );

    expect(response.status).toBe(200);
    const token = mintedToken();
    if (token === undefined) throw new Error('Expected hosted CLI compatibility token');
    expect(decodeJwt(token)).toMatchObject({
      organizationId,
      ssoOrganizationId: 'org_workos_hosted',
      tokenPurpose: 'human-api',
      credentialExchange: false,
    });
  });

  it('omits untrimmed sso_org on the internal compatibility control token instead of failing token exchange', async () => {
    const secretGet = vi.fn(async () => 'synthetic-secret');
    const { call, mintedToken } = await harness(secretGet);

    const response = await call(
      await mint({ org: organizationId, amr: ['sso'], sso_org: ' org_workos_hosted ' }),
      organizationId
    );

    expect(response.status).toBe(200);
    const token = mintedToken();
    if (token === undefined) throw new Error('Expected hosted CLI compatibility token');
    expect(decodeJwt(token)).not.toHaveProperty('ssoOrganizationId');
  });

  it('enforces live organization access for non-stream non-interactive requests', async () => {
    hasEffectiveOrganizationAccess.mockResolvedValue(false);
    const secretGet = vi.fn(async () => 'synthetic-secret');
    const { call } = await harness(secretGet);

    const denied = await call(await mint({ org: organizationId, req: 'workload' }), organizationId);
    expect(denied.status).toBe(403);
    expect(await denied.text()).toBe('Credential does not permit this hosted operation');
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: userId,
      organizationId,
    });
    expect(readInteractiveOrganizationAccess).not.toHaveBeenCalled();
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();

    hasEffectiveOrganizationAccess.mockResolvedValue(true);
    const admitted = await call(
      await mint({ org: organizationId, req: 'workload' }),
      organizationId
    );
    expect(admitted.status).toBe(200);
    expect(secretGet).toHaveBeenCalledTimes(2);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
  });

  it('rejects a token expired within clock-skew tolerance before any lookup', async () => {
    const now = Math.floor(Date.now() / 1000);
    const secretGet = vi.fn(async () => 'synthetic-secret');
    const { call } = await harness(secretGet);

    const response = await call(
      await mint({ org: organizationId, iat: now - 300, exp: now - 30 }),
      organizationId
    );

    expect(response.status).toBe(401);
    expect(await response.text()).toBe('Invalid or expired token');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(findKiloUserPepper).not.toHaveBeenCalled();
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
    expect(secretGet).not.toHaveBeenCalled();
  });

  it('verifies live organization access when admitting an organization stream', async () => {
    readInteractiveOrganizationAccess.mockResolvedValue('not_member');
    const { response } = await openStream({ path: '/kilo/event', org: organizationId });

    expect(response.status).toBe(403);
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: userId,
      organizationId,
      amr: undefined,
      tokenOrganizationId: organizationId,
    });
    expect(hasEffectiveOrganizationAccess).not.toHaveBeenCalled();
  });

  it.each([
    ['/kilo/event', 'not_member'],
    ['/kilo/cloud-agent/event', 'sso_required'],
  ] as const)(
    'closes an open %s stream after organization access becomes %s',
    async (path, denial) => {
      const opened = await openStream({
        path,
        org: organizationId,
        frames: ['data: connected\n\n', 'data: after-revocation\n\n'],
      });
      const { cancelled, reader } = opened;
      expect(opened.response.status).toBe(200);
      if (!reader) throw new Error('Expected a stream');
      const start = Date.now();
      try {
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: connected\n\n');
        expect(findKiloUserPepper).toHaveBeenCalledOnce();
        expect(readInteractiveOrganizationAccess).toHaveBeenCalledOnce();
        readInteractiveOrganizationAccess.mockResolvedValue(denial);
        advanceClock(start, 31_000);
        expect(await reader.read()).toMatchObject({ done: true });
        expect(cancelled).toHaveBeenCalledOnce();
        expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
        expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
        await reader.cancel();
      }
    }
  );

  it.each<[string, null | { pepper: null; blocked: boolean }]>([
    ['/kilo/event', null],
    ['/kilo/cloud-agent/event', { pepper: null, blocked: true }],
  ])(
    'closes an open %s personal stream when the live account is unavailable',
    async (path, account) => {
      const opened = await openStream({
        path,
        frames: ['data: connected\n\n', 'data: after-block\n\n'],
      });
      const { cancelled, reader } = opened;
      expect(opened.response.status).toBe(200);
      if (!reader) throw new Error('Expected a stream');
      const start = Date.now();
      try {
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: connected\n\n');
        expect(findKiloUserPepper).toHaveBeenCalledOnce();
        vi.mocked(findKiloUserPepper).mockResolvedValue(account);
        advanceClock(start, 31_000);
        expect(await reader.read()).toMatchObject({ done: true });
        expect(cancelled).toHaveBeenCalledOnce();
        expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
        expect(getWorkerDb).not.toHaveBeenCalled();
        expect(readInteractiveOrganizationAccess).not.toHaveBeenCalled();
        expect(hasEffectiveOrganizationAccess).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        await reader.cancel();
      }
    }
  );

  it('uses membership without SSO for non-interactive organization streams', async () => {
    const opened = await openStream({
      path: '/kilo/cloud-agent/event',
      org: organizationId,
      claims: { req: 'workload' },
      frames: ['data: connected\n\n', 'data: after-revocation\n\n'],
    });
    const { cancelled, reader } = opened;
    expect(opened.response.status).toBe(200);
    if (!reader) throw new Error('Expected a stream');
    const start = Date.now();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: connected\n\n');
      expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();
      expect(readInteractiveOrganizationAccess).not.toHaveBeenCalled();
      expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
      hasEffectiveOrganizationAccess.mockResolvedValue(false);
      advanceClock(start, 31_000);
      expect(await reader.read()).toMatchObject({ done: true });
      expect(cancelled).toHaveBeenCalledOnce();
      expect(hasEffectiveOrganizationAccess).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      await reader.cancel();
    }
  });

  it.each([
    ['/kilo/event', 'account'],
    ['/kilo/cloud-agent/event', 'organization'],
  ] as const)('fails closed when live revalidation throws on %s (%s)', async (path, failure) => {
    const org = failure === 'organization' ? organizationId : undefined;
    const opened = await openStream({
      path,
      ...(org === undefined ? {} : { org }),
      frames: ['data: connected\n\n', 'data: after-error\n\n'],
    });
    const { cancelled, reader } = opened;
    expect(opened.response.status).toBe(200);
    if (!reader) throw new Error('Expected a stream');
    const start = Date.now();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: connected\n\n');
      if (failure === 'account') {
        vi.mocked(findKiloUserPepper).mockRejectedValue(new Error('database unavailable'));
      } else {
        getWorkerDb.mockImplementation(() => {
          throw new Error('hyperdrive unavailable');
        });
      }
      advanceClock(start, 31_000);
      expect(await reader.read()).toMatchObject({ done: true });
      expect(cancelled).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await reader.cancel();
    }
  });

  it('does not rerun live revalidation for every streamed frame', async () => {
    const opened = await openStream({
      path: '/kilo/event',
      frames: ['data: one\n\n', 'data: two\n\n', 'data: three\n\n', 'data: four\n\n'],
    });
    const { cancelled, reader } = opened;
    expect(opened.response.status).toBe(200);
    if (!reader) throw new Error('Expected a stream');
    const decoder = new TextDecoder();
    const start = Date.now();
    try {
      expect(decoder.decode((await reader.read()).value)).toBe('data: one\n\n');
      expect(decoder.decode((await reader.read()).value)).toBe('data: two\n\n');
      expect(decoder.decode((await reader.read()).value)).toBe('data: three\n\n');
      expect(findKiloUserPepper).toHaveBeenCalledOnce();
      vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: true });
      advanceClock(start, 31_000);
      expect(await reader.read()).toMatchObject({ done: true });
      expect(cancelled).toHaveBeenCalledOnce();
      expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      await reader.cancel();
    }
  });

  it('closes an idle stream after live revalidation fails without waiting for a frame', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const opened = await openStream({
        path: '/kilo/event',
        frames: ['data: connected\n\n'],
      });
      const { cancelled, reader } = opened;
      expect(opened.response.status).toBe(200);
      if (!reader) throw new Error('Expected a stream');
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: connected\n\n');
      vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: true });
      const idle = reader.read();
      await vi.advanceTimersByTimeAsync(31_000);
      expect(await idle).toMatchObject({ done: true });
      expect(cancelled).toHaveBeenCalledOnce();
      expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
      await reader.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('throttles revocation rechecks across streamed frames to the feed refresh cadence', async () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const opened = await openStream({
        path: '/kilo/event',
        frames: ['data: one\n\n', 'data: two\n\n', 'data: three\n\n', 'data: four\n\n'],
      });
      ({ reader } = opened);
      expect(opened.response.status).toBe(200);
      if (!reader) throw new Error('Expected a stream');
      const decoder = new TextDecoder();
      expect(decoder.decode((await reader.read()).value)).toBe('data: one\n\n');
      expect(decoder.decode((await reader.read()).value)).toBe('data: two\n\n');
      expect(checkTokenRecord).not.toHaveBeenCalled();
      vi.setSystemTime(start + 9_999);
      expect(decoder.decode((await reader.read()).value)).toBe('data: three\n\n');
      expect(checkTokenRecord).not.toHaveBeenCalled();
      vi.setSystemTime(start + 10_000);
      expect(decoder.decode((await reader.read()).value)).toBe('data: four\n\n');
      expect(checkTokenRecord).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await reader?.cancel();
    }
  });

  it('throttles the idle revocation timer to the feed refresh cadence', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const opened = await openStream({
        path: '/kilo/event',
        frames: ['data: connected\n\n'],
      });
      const { reader } = opened;
      expect(opened.response.status).toBe(200);
      if (!reader) throw new Error('Expected a stream');
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: connected\n\n');
      expect(checkTokenRecord).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(checkTokenRecord).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(checkTokenRecord).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(checkTokenRecord).toHaveBeenCalledTimes(2);
      await reader.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes a stream on the next frame after token expiration without a revocation recheck', async () => {
    const now = Math.floor(Date.now() / 1000);
    const opened = await openStream({
      path: '/kilo/event',
      claims: { exp: now + 5 },
      frames: ['data: connected\n\n', 'data: after-expiry\n\n'],
    });
    const { cancelled, reader } = opened;
    expect(opened.response.status).toBe(200);
    if (!reader) throw new Error('Expected a stream');
    const start = Date.now();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: connected\n\n');
      expect(checkTokenRecord).not.toHaveBeenCalled();
      advanceClock(start, 6_000);
      expect(await reader.read()).toMatchObject({ done: true });
      expect(cancelled).toHaveBeenCalledOnce();
      expect(checkTokenRecord).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await reader.cancel();
    }
  });

  it('reuses cached account and organization lookups across stream opens', async () => {
    const first = await openStream({ path: '/kilo/event', org: organizationId });
    const second = await openStream({ path: '/kilo/event', org: organizationId });
    try {
      expect(first.response.status).toBe(200);
      expect(second.response.status).toBe(200);
      expect(findKiloUserPepper).toHaveBeenCalledOnce();
      expect(readInteractiveOrganizationAccess).toHaveBeenCalledOnce();
    } finally {
      await first.reader?.cancel();
      await second.reader?.cancel();
    }
  });

  it('shares stream revalidation lookups across open streams within the TTL', async () => {
    const start = Date.now();
    const first = await openStream({
      path: '/kilo/event',
      frames: ['data: one\n\n', 'data: two\n\n'],
    });
    const second = await openStream({
      path: '/kilo/event',
      frames: ['data: one\n\n', 'data: two\n\n'],
    });
    try {
      expect(first.response.status).toBe(200);
      expect(second.response.status).toBe(200);
      expect(await first.reader?.read()).toMatchObject({ done: false });
      expect(await second.reader?.read()).toMatchObject({ done: false });
      expect(findKiloUserPepper).toHaveBeenCalledOnce();

      advanceClock(start, 31_000);
      expect(await first.reader?.read()).toMatchObject({ done: false });
      expect(await second.reader?.read()).toMatchObject({ done: false });
      expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      await first.reader?.cancel();
      await second.reader?.cancel();
    }
  });

  it('expires stream cache entries after STREAM_REVALIDATION_MS', async () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    try {
      const first = await openStream({ path: '/kilo/event', org: organizationId });
      const second = await openStream({ path: '/kilo/event', org: organizationId });
      try {
        expect(first.response.status).toBe(200);
        expect(second.response.status).toBe(200);
        expect(findKiloUserPepper).toHaveBeenCalledOnce();
        expect(readInteractiveOrganizationAccess).toHaveBeenCalledOnce();

        vi.setSystemTime(start + 30_000);
        const third = await openStream({ path: '/kilo/event', org: organizationId });
        try {
          expect(third.response.status).toBe(200);
          expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
          expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(2);
        } finally {
          await third.reader?.cancel();
        }
      } finally {
        await first.reader?.cancel();
        await second.reader?.cancel();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not cache stream refusals or blocked accounts', async () => {
    readInteractiveOrganizationAccess.mockResolvedValue('not_member');
    const first = await openStream({ path: '/kilo/event', org: organizationId });
    const second = await openStream({ path: '/kilo/event', org: organizationId });
    expect(first.response.status).toBe(403);
    expect(second.response.status).toBe(403);
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(2);

    clearHostedCliAuthCaches();
    vi.mocked(findKiloUserPepper).mockClear();
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: true });
    const blockedFirst = await openStream({ path: '/kilo/event' });
    const blockedSecond = await openStream({ path: '/kilo/event' });
    expect(blockedFirst.response.status).toBe(401);
    expect(blockedSecond.response.status).toBe(401);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
  });

  it('does not cache stream lookup errors', async () => {
    vi.mocked(findKiloUserPepper).mockRejectedValueOnce(new Error('synthetic account outage'));
    const failedAccount = await openStream({ path: '/kilo/event' });
    expect(failedAccount.response.status).toBe(503);
    const recoveredAccount = await openStream({ path: '/kilo/event' });
    expect(recoveredAccount.response.status).toBe(200);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
    await recoveredAccount.reader?.cancel();

    readInteractiveOrganizationAccess.mockRejectedValueOnce(new Error('synthetic policy outage'));
    const failedOrg = await openStream({ path: '/kilo/event', org: organizationId });
    expect(failedOrg.response.status).toBe(503);
    const recoveredOrg = await openStream({ path: '/kilo/event', org: organizationId });
    expect(recoveredOrg.response.status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(2);
    await recoveredOrg.reader?.cancel();
  });

  it('separates interactive and membership organization stream cache keys', async () => {
    const interactive = await openStream({ path: '/kilo/event', org: organizationId });
    const membership = await openStream({
      path: '/kilo/event',
      org: organizationId,
      claims: { req: 'workload' },
    });
    try {
      expect(interactive.response.status).toBe(200);
      expect(membership.response.status).toBe(200);
      expect(readInteractiveOrganizationAccess).toHaveBeenCalledOnce();
      expect(hasEffectiveOrganizationAccess).toHaveBeenCalledOnce();
    } finally {
      await interactive.reader?.cancel();
      await membership.reader?.cancel();
    }
  });

  it('closes an org-scoped stream when the (sub, org) membership cutoff is published', async () => {
    const start = Date.now() + 60_000;
    const issuedAt = Math.floor(start / 1000);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const opened = await openStream({
        path: '/kilo/event',
        org: organizationId,
        claims: { iat: issuedAt, exp: issuedAt + 600 },
        frames: ['data: before-removal\n\n', 'data: after-removal\n\n'],
      });
      ({ reader } = opened);
      expect(opened.response.status).toBe(200);
      if (!reader) throw new Error('Expected a stream');
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(
        'data: before-removal\n\n'
      );

      await (
        await fixture
      ).setRevokedBefore({
        [await orgMembershipRevocationKey(userId, organizationId)]: issuedAt,
      });
      vi.setSystemTime(start + 35_000);
      expect(await reader.read()).toMatchObject({ done: true });
      expect(opened.cancelled).toHaveBeenCalledOnce();
      expect(checkTokenRecord).toHaveBeenCalledOnce();
    } finally {
      await (await fixture).setRevokedBefore({});
      vi.useRealTimers();
      await reader?.cancel();
    }
  });
});
