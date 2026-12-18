import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import type * as OrganizationSso from '@kilocode/worker-utils/organization-sso';
import { createUtsFixture, type FixtureClaims } from '@kilocode/worker-uts-auth/testing';
import type { HonoContext } from '../hono-context.js';
import type { Env } from '../types.js';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({ findKiloUserPepper: vi.fn() }));

const admitsInteractiveOrganizationCredential = vi.hoisted(() => vi.fn());
vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSso>()),
  admitsInteractiveOrganizationCredential,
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

const { hostedCliAuth } = await import('./hosted-cli-auth.js');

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
  app.get('/trpc/*', async c => {
    const hosted = await hostedCliAuth(c, new URL(c.req.url));
    if (!hosted) return c.text('not found', 404);
    if (hosted instanceof Response) return hosted;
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
  return { call };
}

describe('hostedCliAuth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getWorkerDb.mockReturnValue({});
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
    admitsInteractiveOrganizationCredential.mockResolvedValue(true);
  });

  it('dispatches the pepper, org SSO, and secret lookups concurrently', async () => {
    const barrier = concurrencyBarrier(3);
    vi.mocked(findKiloUserPepper).mockImplementation(() =>
      barrier({ pepper: null, blocked: false })
    );
    admitsInteractiveOrganizationCredential.mockImplementation(() => barrier(true));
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
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledOnce();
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

  it('maps a synchronous SSO database client failure to sso_policy_unavailable', async () => {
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
    expect(secretGet).toHaveBeenCalledOnce();
    expect(mockLogger.withFields).toHaveBeenCalledWith({
      event: 'cloud_agent_next_hosted_cli_auth_failed',
      reason: 'sso_policy_unavailable',
    });
  });

  it('keeps the account failure ahead of simultaneous SSO and secret rejections', async () => {
    vi.mocked(findKiloUserPepper).mockImplementation(() => {
      throw new Error('pepper lookup failed');
    });
    admitsInteractiveOrganizationCredential.mockRejectedValue(new Error('sso lookup failed'));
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
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledOnce();
    expect(secretGet).toHaveBeenCalledOnce();
    expect(mockLogger.withFields).toHaveBeenCalledWith({
      event: 'cloud_agent_next_hosted_cli_auth_failed',
      reason: 'credential_exchange_failed',
    });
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
});
