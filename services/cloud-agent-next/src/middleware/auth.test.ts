import { Hono } from 'hono';
import { TRPC_ERROR_CODES_BY_KEY } from '@trpc/server/rpc';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import {
  createUtsFixture,
  FIXTURE_BLOCKED_SUBJECT,
  FIXTURE_REVOKED_SESSION,
  type FixtureClaims,
} from '@kilocode/worker-uts-auth/testing';
import type * as ValidateKiloTokenModule from '../validate-kilo-token.js';
import type { HonoContext } from '../hono-context.js';
import type { Env } from '../types.js';

vi.mock('../validate-kilo-token.js', async () => {
  const actual = await vi.importActual<typeof ValidateKiloTokenModule>('../validate-kilo-token.js');
  return {
    ...actual,
    validateKiloToken: vi.fn(),
  };
});

vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({ findKiloUserPepper: vi.fn() }));

vi.mock('../logger.js', () => {
  const logger = {
    setTags: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    withFields: vi.fn(),
  };
  logger.withFields.mockReturnValue(logger);
  return {
    logger,
    withLogTags: async (_tags: unknown, fn: () => Promise<unknown>) => fn(),
    WithLogTags:
      () =>
      (
        _target: unknown,
        _propertyKey: string,
        descriptor: PropertyDescriptor
      ): PropertyDescriptor =>
        descriptor,
  };
});

const { authMiddleware, sessionReaderResourceMetadata } = await import('./auth.js');
const { validateKiloToken } = await import('../validate-kilo-token.js');
const { logger } = await import('../logger.js');
const fixture = createUtsFixture();

describe('authMiddleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateKiloToken).mockResolvedValue({ success: false, error: 'Invalid token' });
  });

  it('returns a non-retryable unauthorized client error without changing message or path', async () => {
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', authMiddleware);
    app.post('/trpc/:procedure', c => c.json({ ok: true }));

    const response = await app.fetch(
      new Request('https://worker.test/trpc/send', { method: 'POST' }),
      { NEXTAUTH_SECRET: 'secret', HYPERDRIVE: { connectionString: 'postgres://test' } } as Env
    );
    const body: any = await response.json();

    expect(response.status).toBe(401);
    expect(body.error.message).toBe('Invalid token');
    expect(body.error.data).toMatchObject({
      path: 'send',
      clientError: {
        code: 'UNAUTHORIZED',
        message: 'Invalid token',
        retryable: false,
      },
    });
  });

  it('returns a retryable service-unavailable envelope when token validation throws', async () => {
    vi.mocked(validateKiloToken).mockRejectedValue(new Error('pepper query failed'));
    const handler = vi.fn(() => new Response('ok'));
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', authMiddleware);
    app.post('/trpc/:procedure', handler);

    const response = await app.fetch(
      new Request('https://worker.test/trpc/getSession', {
        method: 'POST',
        headers: { Authorization: 'Bearer secret-token-value' },
      }),
      { NEXTAUTH_SECRET: 'secret', HYPERDRIVE: { connectionString: 'postgres://test' } } as Env
    );
    const body: any = await response.json();

    expect(response.status).toBe(503);
    expect(body.error).toMatchObject({
      message: 'Authentication is temporarily unavailable',
      code: TRPC_ERROR_CODES_BY_KEY.SERVICE_UNAVAILABLE,
      data: {
        code: 'SERVICE_UNAVAILABLE',
        httpStatus: 503,
        path: 'getSession',
        clientError: { code: 'SERVICE_UNAVAILABLE', retryable: true },
      },
    });
    expect(handler).not.toHaveBeenCalled();
    expect(logger.withFields).toHaveBeenCalledWith({ error: 'pepper query failed' });
    expect(JSON.stringify(vi.mocked(logger.withFields).mock.calls)).not.toContain(
      'secret-token-value'
    );
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret-token-value');
  });

  it('resolves NEXTAUTH_SECRET from Secrets Store before validating the token', async () => {
    vi.mocked(validateKiloToken).mockResolvedValue({
      success: true,
      userId: 'user-1',
      token: 'token-1',
    });
    const secretBinding = { get: vi.fn(async () => 'secret-from-store') };
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', authMiddleware);
    app.post('/trpc/:procedure', c => c.json({ ok: true }));

    const response = await app.fetch(
      new Request('https://worker.test/trpc/send', {
        method: 'POST',
        headers: { Authorization: 'Bearer token-1' },
      }),
      {
        NEXTAUTH_SECRET: secretBinding,
        HYPERDRIVE: { connectionString: 'postgres://test' },
      } as unknown as Env
    );

    expect(response.status).toBe(200);
    expect(secretBinding.get).toHaveBeenCalledOnce();
    expect(validateKiloToken).toHaveBeenCalledWith('Bearer token-1', {
      secret: 'secret-from-store',
      connectionString: 'postgres://test',
    });
  });

  it('preserves verified scope for preparation and management and rejects unrelated Worker paths', async () => {
    const cloudAgentAuthority = {
      version: 1 as const,
      ownerId: 'user-1',
      parentSessionId: 'workspace_12345678-1234-4234-8234-123456789abc',
      organizationId: null,
      authorizationId: '12345678-1234-4234-8234-123456789abc',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
    };
    vi.mocked(validateKiloToken).mockResolvedValue({
      success: true,
      userId: 'user-1',
      token: 'scoped-token',
      cloudAgentAuthority,
    });
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', authMiddleware);
    app.post('/trpc/:procedure', c => c.json({ authority: c.get('cloudAgentAuthority') }));
    const env = {
      NEXTAUTH_SECRET: 'secret',
      HYPERDRIVE: { connectionString: 'postgres://fixture' },
    } as Env;
    for (const path of [
      'prepareSession',
      'listChildSessions',
      'getSession',
      'getMessageResult',
      'interruptSession',
      'sendMessageV2',
      'createWorktreeChat',
    ]) {
      const allowed = await app.fetch(
        new Request(`https://worker.test/trpc/${path}`, { method: 'POST' }),
        env
      );
      expect(allowed.status, path).toBe(200);
      expect(await allowed.json()).toEqual({ authority: cloudAgentAuthority });
    }
    expect(validateKiloToken).toHaveBeenCalledWith(
      null,
      expect.objectContaining({ allowCloudAgentAuthority: true })
    );
    for (const path of ['start', 'send', 'updateSession', 'deleteSession', 'prepareSession,send']) {
      const denied = await app.fetch(
        new Request(`https://worker.test/trpc/${path}`, { method: 'POST' }),
        env
      );
      expect(denied.status, path).toBe(403);
    }
  });
});

describe('UTS session-reader admission', () => {
  const claims = {
    aud: 'cloud-agent-next',
    scope: 'cloud-agent-next:sessions.read',
    sub: 'current-app-user',
    client_id: 'kilo-web',
  };
  const mint = async (overrides: Partial<FixtureClaims> = {}) =>
    (await fixture).mint({ ...claims, ...overrides });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateKiloToken).mockResolvedValue({ success: false, error: 'Invalid token' });
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
  });

  async function request(
    token: string,
    {
      path = '/trpc/getSession',
      method = 'GET',
      overrides = {},
    }: {
      path?: string;
      method?: string;
      overrides?: Partial<Env>;
    } = {}
  ) {
    const secret = { get: vi.fn(async () => 'synthetic-legacy-secret') };
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', authMiddleware);
    app.all('/trpc/*', c =>
      c.json({
        scoped: c.get('utsSessionReaderUserId'),
        worktreeDeleteUserId: c.get('utsSoleWorktreeDeleteUserId'),
        userId: c.get('userId'),
        hasToken: c.get('authToken') !== undefined,
      })
    );
    const pending: Promise<unknown>[] = [];
    const env = {
      NEXTAUTH_SECRET: secret,
      HYPERDRIVE: { connectionString: 'postgres://fixture' },
      USER_BEARER_ACCEPT: 'legacy-and-uts',
      ENVIRONMENT: 'development',
      UTS_FEED: (await fixture).feed,
      ...overrides,
    } as Env;
    const response = await app.request(
      path,
      { method, headers: { authorization: `Bearer ${token}` } },
      env,
      {
        waitUntil: promise => void pending.push(promise),
        props: {},
        passThroughOnException() {},
      }
    );
    await Promise.allSettled(pending);
    return { response, secret };
  }

  it('uses only legacy admission for flag-off and for legacy-shaped bearers in dual', async () => {
    vi.mocked(validateKiloToken).mockResolvedValue({
      success: true,
      userId: 'legacy',
      token: 'legacy',
    });
    const { calls } = await fixture;
    const before = { ...calls };
    for (const mode of [undefined, 'legacy-only', 'legacy-and-uts']) {
      const { response } = await request('legacy', { overrides: { USER_BEARER_ACCEPT: mode } });
      expect(await response.json()).toEqual({ userId: 'legacy', hasToken: true });
    }
    expect(calls).toEqual(before);
    expect(findKiloUserPepper).not.toHaveBeenCalled();
  });

  it('admits only a scoped identity without reading NEXTAUTH_SECRET or doing warm feed I/O', async () => {
    const token = await mint();
    const { calls } = await fixture;
    const cold = await request(token);
    expect(cold.response.status).toBe(200);
    expect(await cold.response.json()).toEqual({ scoped: claims.sub, hasToken: false });
    expect(cold.secret.get).not.toHaveBeenCalled();
    const before = { ...calls };
    expect((await request(token)).response.status).toBe(200);
    expect(calls).toEqual(before);
    expect(findKiloUserPepper).toHaveBeenCalledWith('postgres://fixture', claims.sub);
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<FixtureClaims>, number]>([
    ['audience', { aud: 'kilo-api' }, 403],
    ['scope', { scope: 'cloud-agent-next:sessions.write' }, 403],
    ['issuer', { iss: 'https://sts.fixture.test' }, 401],
    ['environment', { env: 'production' }, 401],
    ['session', { sid: undefined }, 401],
    ['revoked session', { sid: FIXTURE_REVOKED_SESSION }, 401],
    ['blocked subject', { sub: FIXTURE_BLOCKED_SUBJECT }, 401],
    ['client', { client_id: 'kilo-cli' }, 403],
    ['actor', { act: { sub: 'workload' } }, 403],
    ['organization', { org: '11111111-1111-4111-8111-111111111111' }, 403],
  ])(
    'refuses wrong %s before account lookup without legacy fallback',
    async (_name, overrides, status) => {
      const { response, secret } = await request(await mint(overrides));
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(findKiloUserPepper).not.toHaveBeenCalled();
      expect(validateKiloToken).not.toHaveBeenCalled();
      expect(secret.get).not.toHaveBeenCalled();
    }
  );

  it('fails closed with no feed and keeps current app account and outage checks', async () => {
    const token = await mint();
    const missingFeed = await request(token, { overrides: { UTS_FEED: undefined } });
    expect(missingFeed.response.status).toBe(500);
    expect(findKiloUserPepper).not.toHaveBeenCalled();
    vi.mocked(findKiloUserPepper).mockResolvedValueOnce(undefined);
    expect((await request(token)).response.status).toBe(401);
    vi.mocked(findKiloUserPepper).mockResolvedValueOnce({ pepper: null, blocked: true });
    expect((await request(token)).response.status).toBe(401);
    vi.mocked(findKiloUserPepper).mockRejectedValueOnce(new Error('app account query failed'));
    expect((await request(token)).response.status).toBe(503);
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('opts in only an exact pending-interactions GET with its own personal scope', async () => {
    const path = '/trpc/getPendingInteractions';
    const overrides = { UTS_PENDING_INTERACTIONS_READ_ACCEPT: 'true' };
    const token = await mint({ scope: 'cloud-agent-next:pending-interactions.read' });
    expect((await request(token, { path })).response.status).toBe(401);
    expect((await request(token, { path, method: 'POST', overrides })).response.status).toBe(401);
    expect((await request(token, { path: `${path},getSession`, overrides })).response.status).toBe(
      401
    );
    vi.mocked(validateKiloToken).mockClear();
    expect((await request(await mint(), { path, overrides })).response.status).toBe(403);
    const orgToken = await mint({
      scope: 'cloud-agent-next:pending-interactions.read',
      org: '11111111-1111-4111-8111-111111111111',
    });
    expect((await request(orgToken, { path, overrides })).response.status).toBe(403);
    expect((await request(token)).response.status).toBe(403);
    const { response, secret } = await request(token, { path, overrides });
    expect(await response.json()).toEqual({ scoped: claims.sub, hasToken: false });
    expect(secret.get).not.toHaveBeenCalled();
    expect(validateKiloToken).not.toHaveBeenCalled();

    vi.mocked(validateKiloToken).mockResolvedValueOnce({
      success: true,
      userId: 'legacy',
      token: 'legacy',
    });
    const legacy = await request('legacy', { path, overrides });
    expect(await legacy.response.json()).toEqual({ userId: 'legacy', hasToken: true });
  });

  it('adds only the opted-in preparation GET using the same live personal reader policy', async () => {
    const path = '/trpc/getPreparationAttempts';
    const token = await mint();
    const overrides = { UTS_PREPARATION_READ_ACCEPT: 'true' };
    expect((await request(token, { path })).response.status).toBe(401);
    const { response, secret } = await request(token, { path, overrides });
    expect(await response.json()).toEqual({ scoped: claims.sub, hasToken: false });
    expect(secret.get).not.toHaveBeenCalled();
    vi.mocked(validateKiloToken).mockClear();

    for (const claims of [
      { sid: undefined },
      { aud: 'kilo-api' },
      { org: '11111111-1111-4111-8111-111111111111' },
      { client_id: 'kilo-cli' },
    ]) {
      const { response } = await request(await mint(claims), { path, overrides });
      expect([401, 403]).toContain(response.status);
      expect(await response.json()).toMatchObject({
        error: { data: { path: 'getPreparationAttempts' } },
      });
    }
    expect(validateKiloToken).not.toHaveBeenCalled();

    for (const options of [
      { path, method: 'POST' },
      { path: `${path}/` },
      { path: `${path},getSession?batch=1` },
    ]) {
      expect((await request(token, { ...options, overrides })).response.status).toBe(401);
    }
  });

  it('does not offer UTS admission to other procedures, non-GET requests, or mixed batches', async () => {
    const token = await mint();
    const { calls } = await fixture;
    const before = { ...calls };
    for (const options of [
      { path: '/trpc/getMessageResult' },
      { path: '/trpc/getSession,start?batch=1' },
      { method: 'POST' },
      { path: '/trpc/prepareSession', method: 'POST' },
      { path: '/trpc/initiateFromKilocodeSessionV2', method: 'POST' },
    ]) {
      expect((await request(token, options)).response.status).toBe(401);
    }
    expect(calls).toEqual(before);
    expect(findKiloUserPepper).not.toHaveBeenCalled();
  });

  it('accepts a live sole-worktree delete scope only on the enabled single POST', async () => {
    const scope = 'cloud-agent-next:worktrees.delete-sole-session';
    const path = '/trpc/deleteWorktree';
    const options = {
      path,
      method: 'POST',
      overrides: { UTS_SOLE_WORKTREE_DELETE_ACCEPT: 'true' },
    };
    const token = await mint({ scope });
    const { response, secret } = await request(token, options);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ worktreeDeleteUserId: claims.sub, hasToken: false });
    expect(validateKiloToken).not.toHaveBeenCalled();
    expect(secret.get).not.toHaveBeenCalled();

    for (const claims of [
      { scope: 'cloud-agent-next:sessions.read' },
      { scope, sid: FIXTURE_REVOKED_SESSION },
      { scope, org: '11111111-1111-4111-8111-111111111111' },
      { scope, client_id: 'kilo-cli' },
    ]) {
      expect([401, 403]).toContain((await request(await mint(claims), options)).response.status);
    }
    expect(validateKiloToken).not.toHaveBeenCalled();

    for (const outside of [
      { ...options, overrides: {} },
      { ...options, method: 'GET' },
      { ...options, path: `${path}?batch=1` },
      { ...options, path: `${path},deleteSession?batch=1` },
      { ...options, path: '/trpc/deleteHostedWorkspaceSession' },
      { ...options, path: '/trpc/deleteSession' },
    ]) {
      expect((await request(token, outside)).response.status).toBe(401);
    }

    vi.mocked(validateKiloToken).mockResolvedValue({
      success: true,
      userId: 'legacy',
      token: 'legacy',
    });
    const legacy = await request('legacy', options);
    expect(await legacy.response.json()).toEqual({ userId: 'legacy', hasToken: true });
  });
});

describe('UTS resource metadata', () => {
  const fixture = createUtsFixture();
  const metadataBody = z.object({ scopes_supported: z.array(z.string()) });

  async function advertisedScopes(overrides: Partial<Env>): Promise<string[]> {
    const app = new Hono<HonoContext>();
    app.get('/.well-known/oauth-protected-resource', sessionReaderResourceMetadata);
    const response = await app.request('/.well-known/oauth-protected-resource', undefined, {
      USER_BEARER_ACCEPT: 'legacy-and-uts',
      ENVIRONMENT: 'development',
      UTS_FEED: (await fixture).feed,
      ...overrides,
    } as Env);
    expect(response.status).toBe(200);
    return metadataBody.parse(await response.json()).scopes_supported;
  }

  it.each<[Partial<Env>, string[]]>([
    [{}, ['cloud-agent-next:sessions.read']],
    [
      { UTS_PENDING_INTERACTIONS_READ_ACCEPT: 'true' },
      ['cloud-agent-next:sessions.read', 'cloud-agent-next:pending-interactions.read'],
    ],
    [
      { UTS_SOLE_WORKTREE_DELETE_ACCEPT: 'true' },
      ['cloud-agent-next:sessions.read', 'cloud-agent-next:worktrees.delete-sole-session'],
    ],
    [
      {
        UTS_PENDING_INTERACTIONS_READ_ACCEPT: 'true',
        UTS_SOLE_WORKTREE_DELETE_ACCEPT: 'true',
      },
      [
        'cloud-agent-next:sessions.read',
        'cloud-agent-next:pending-interactions.read',
        'cloud-agent-next:worktrees.delete-sole-session',
      ],
    ],
  ])('advertises only the independently enabled scopes for %j', async (overrides, expected) => {
    expect(await advertisedScopes(overrides)).toEqual(expected);
  });
});

describe('UTS environment build-read admission', () => {
  const claims = {
    aud: 'cloud-agent-next',
    scope: 'cloud-agent-next:environment-build.read',
    sub: 'current-app-user',
    client_id: 'kilo-web',
  };
  const mint = async (overrides: Partial<FixtureClaims> = {}) =>
    (await fixture).mint({ ...claims, ...overrides });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateKiloToken).mockResolvedValue({ success: false, error: 'Invalid token' });
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
  });

  async function request(
    token: string,
    {
      path = '/trpc/getEnvironmentBuildStatus',
      method = 'GET',
      overrides = {},
    }: {
      path?: string;
      method?: string;
      overrides?: Partial<Env>;
    } = {}
  ) {
    const secret = { get: vi.fn(async () => 'synthetic-legacy-secret') };
    const read = vi.fn();
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', authMiddleware);
    app.all('/trpc/*', c => {
      read();
      return c.json({
        scoped: c.get('utsEnvironmentBuildReadUserId'),
        userId: c.get('userId'),
        hasToken: c.get('authToken') !== undefined,
      });
    });
    const pending: Promise<unknown>[] = [];
    const env = {
      NEXTAUTH_SECRET: secret,
      HYPERDRIVE: { connectionString: 'postgres://fixture' },
      USER_BEARER_ACCEPT: 'legacy-and-uts',
      ENVIRONMENT: 'development',
      UTS_FEED: (await fixture).feed,
      UTS_ENVIRONMENT_BUILD_READ_ACCEPT: 'true',
      ...overrides,
    } as Env;
    const response = await app.request(
      path,
      { method, headers: { authorization: `Bearer ${token}` } },
      env,
      {
        waitUntil: promise => void pending.push(promise),
        props: {},
        passThroughOnException() {},
      }
    );
    await Promise.allSettled(pending);
    return { response, secret, read };
  }

  it('keeps legacy admission while the switch is off', async () => {
    vi.mocked(validateKiloToken).mockResolvedValue({
      success: true,
      userId: 'legacy',
      token: 'legacy',
    });
    const { calls } = await fixture;
    const before = { ...calls };
    for (const mode of [undefined, 'legacy-only', 'legacy-and-uts']) {
      const { response } = await request('legacy', {
        overrides: { USER_BEARER_ACCEPT: mode, UTS_ENVIRONMENT_BUILD_READ_ACCEPT: undefined },
      });
      expect(await response.json()).toEqual({ userId: 'legacy', hasToken: true });
    }
    expect(calls).toEqual(before);
    expect(findKiloUserPepper).not.toHaveBeenCalled();
  });

  it('refuses an otherwise valid signed build-read bearer while the switch is unset', async () => {
    const { response, read } = await request(await mint(), {
      path: '/trpc/getEnvironmentBuildLogs',
      overrides: {
        USER_BEARER_ACCEPT: 'legacy-and-uts',
        UTS_ENVIRONMENT_BUILD_READ_ACCEPT: undefined,
      },
    });
    expect(response.status).toBe(401);
    expect(findKiloUserPepper).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('advertises the build scope only with its receiver switch enabled', async () => {
    const app = new Hono<HonoContext>();
    app.get('/.well-known/oauth-protected-resource', sessionReaderResourceMetadata);
    const env = {
      USER_BEARER_ACCEPT: 'legacy-and-uts',
      ENVIRONMENT: 'development',
      UTS_FEED: (await fixture).feed,
      UTS_PENDING_INTERACTIONS_READ_ACCEPT: 'true',
    } as Env;
    const path = '/.well-known/oauth-protected-resource';
    const off = await app.request(path, {}, env);
    expect(await off.json()).toMatchObject({
      scopes_supported: [
        'cloud-agent-next:sessions.read',
        'cloud-agent-next:pending-interactions.read',
      ],
    });
    const on = await app.request(path, {}, { ...env, UTS_ENVIRONMENT_BUILD_READ_ACCEPT: 'true' });
    expect(await on.json()).toMatchObject({
      scopes_supported: [
        'cloud-agent-next:sessions.read',
        'cloud-agent-next:pending-interactions.read',
        claims.scope,
      ],
    });
  });

  it('admits a scoped identity on each exact read path without reading NEXTAUTH_SECRET', async () => {
    const token = await mint();
    const { calls } = await fixture;
    for (const path of ['/trpc/getEnvironmentBuildStatus', '/trpc/getEnvironmentBuildLogs']) {
      const { response, secret } = await request(token, { path });
      expect(response.status, path).toBe(200);
      expect(await response.json()).toEqual({ scoped: claims.sub, hasToken: false });
      expect(secret.get).not.toHaveBeenCalled();
    }
    const before = { ...calls };
    expect((await request(token)).response.status).toBe(200);
    expect(calls).toEqual(before);
    expect(findKiloUserPepper).toHaveBeenCalledWith('postgres://fixture', claims.sub);
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<FixtureClaims>, number]>([
    ['audience', { aud: 'kilo-api' }, 403],
    ['scope', { scope: 'cloud-agent-next:environment-build.write' }, 403],
    ['session scope', { scope: 'cloud-agent-next:sessions.read' }, 403],
    ['issuer', { iss: 'https://sts.fixture.test' }, 401],
    ['environment', { env: 'production' }, 401],
    ['session', { sid: undefined }, 401],
    ['revoked session', { sid: FIXTURE_REVOKED_SESSION }, 401],
    ['client', { client_id: 'kilo-cli' }, 403],
    ['actor', { act: { sub: 'workload' } }, 403],
    ['organization', { org: '11111111-1111-4111-8111-111111111111' }, 403],
  ])(
    'refuses wrong %s before account lookup without a legacy fallback',
    async (_name, overrides, status) => {
      const { response, secret } = await request(await mint(overrides));
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(findKiloUserPepper).not.toHaveBeenCalled();
      expect(validateKiloToken).not.toHaveBeenCalled();
      expect(secret.get).not.toHaveBeenCalled();
    }
  );

  it('keeps the app account block and outage checks', async () => {
    const token = await mint();
    const missingFeed = await request(token, { overrides: { UTS_FEED: undefined } });
    expect(missingFeed.response.status).toBe(500);
    expect(findKiloUserPepper).not.toHaveBeenCalled();
    vi.mocked(findKiloUserPepper).mockResolvedValueOnce(undefined);
    expect((await request(token)).response.status).toBe(401);
    vi.mocked(findKiloUserPepper).mockResolvedValueOnce({ pepper: null, blocked: true });
    expect((await request(token)).response.status).toBe(401);
    vi.mocked(findKiloUserPepper).mockRejectedValueOnce(new Error('app account query failed'));
    expect((await request(token)).response.status).toBe(503);
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('offers the read to no other procedure, method or legacy-only deployment', async () => {
    const token = await mint();
    const { calls } = await fixture;
    const before = { ...calls };
    for (const options of [
      { path: '/trpc/buildEnvironment' },
      { path: '/trpc/cancelEnvironmentBuild' },
      { path: '/trpc/getEnvironmentBuildStatus,getEnvironmentBuildLogs?batch=1' },
      { method: 'POST' },
      { overrides: { USER_BEARER_ACCEPT: 'legacy-only' } },
    ]) {
      expect((await request(token, options)).response.status).toBe(401);
    }
    expect((await request(token, { path: '/trpc/getSession' })).response.status).toBe(403);
    expect(calls).toEqual(before);
    expect(findKiloUserPepper).not.toHaveBeenCalled();
  });
});
