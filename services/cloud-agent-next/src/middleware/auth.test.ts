import { Hono } from 'hono';
import { trpcServer } from '@hono/trpc-server';
import { TRPC_ERROR_CODES_BY_KEY } from '@trpc/server/rpc';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { WORKTREE_CHAT_SCOPE } from '@kilocode/worker-utils/worktree-runtime-grant';
import { verifyKiloTokenForPolicy } from '@kilocode/worker-utils/kilo-token-policy';
import {
  createUtsFixture,
  FIXTURE_BLOCKED_SUBJECT,
  FIXTURE_REVOKED_SESSION,
  type FixtureClaims,
} from '@kilocode/worker-uts-auth/testing';
import type * as ValidateKiloTokenModule from '../validate-kilo-token.js';
import type { HonoContext } from '../hono-context.js';
import type { Env } from '../types.js';
import { hostedCliAuth } from './hosted-cli-auth.js';
import { handleKiloFacadeRequest } from '../kilo-facade/user-kilo-facade.js';
import { listHostedWorkspaces } from '../router/handlers/hosted-workspace-list.js';
import { router } from '../router/auth.js';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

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
    withTags: vi.fn(),
  };
  logger.withFields.mockReturnValue(logger);
  logger.withTags.mockReturnValue(logger);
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
const { appRouter } = await import('../router.js');
const { createTrpcContext } = await import('../trpc-context.js');

// One fixture for the whole file: the module-scope gates cache the verifier for an environment,
// and a second fixture would sign with keys that verifier never learned.
const utsFixture = createUtsFixture();
const { validateKiloToken } = await import('../validate-kilo-token.js');
const { logger } = await import('../logger.js');
const fixture = utsFixture;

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
  const fixture = utsFixture;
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
      headers = {},
    }: {
      path?: string;
      method?: string;
      overrides?: Partial<Env>;
      headers?: Record<string, string>;
    } = {}
  ) {
    const secret = { get: vi.fn(async () => 'synthetic-legacy-secret') };
    const app = new Hono<HonoContext>();
    let internalToken: string | undefined;
    app.use('/trpc/*', authMiddleware);
    app.all('/trpc/*', c => {
      internalToken = c.get('authToken');
      return c.json({
        scoped: c.get('utsSessionReaderUserId'),
        organization: c.get('utsSessionReaderOrganizationId'),
        worktreeDeleteUserId: c.get('utsSoleWorktreeDeleteUserId'),
        sessionDeleteUserId: c.get('utsSessionDeleteUserId'),
        hostedDeleteUserId: c.get('utsHostedWorkspaceDeleteUserId'),
        userId: c.get('userId'),
        hasToken: internalToken !== undefined,
      });
    });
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
      { method, headers: { authorization: `Bearer ${token}`, ...headers } },
      env,
      {
        waitUntil: promise => void pending.push(promise),
        props: {},
        passThroughOnException() {},
      }
    );
    await Promise.allSettled(pending);
    return { response, secret, internalToken };
  }

  it('keeps the derived credential out of real hosted tRPC and native facade responses', async () => {
    const bearer = await mint({ client_id: 'kilo-cli' });
    const env = {
      NEXTAUTH_SECRET: { get: async () => 'synthetic-legacy-secret' },
      HYPERDRIVE: { connectionString: 'postgres://fixture' },
      USER_BEARER_ACCEPT: 'legacy-and-uts',
      ENVIRONMENT: 'development',
      UTS_FEED: (await fixture).feed,
      SESSION_INGEST: {
        listCloudAgentRootSessions: async () => ({ items: [], nextCursor: null }),
        listCloudAgentWorkspaces: async () => ({ items: [], nextCursor: null }),
      } satisfies Pick<
        Env['SESSION_INGEST'],
        'listCloudAgentRootSessions' | 'listCloudAgentWorkspaces'
      >,
    } as unknown as Env;
    const app = new Hono<HonoContext>();
    let internalToken: string | undefined;
    app.use('/trpc/*', authMiddleware);
    app.use(
      '/trpc/*',
      trpcServer({
        endpoint: '/trpc',
        router: router({ listHostedWorkspaces }),
        createContext: (_, c) => {
          internalToken = c.get('authToken');
          return {
            env: c.env,
            request: c.req.raw,
            userId: c.get('userId'),
            authToken: internalToken,
          };
        },
      })
    );
    app.get('/kilo/session', async c => {
      const hosted = await hostedCliAuth(c, new URL(c.req.url));
      if (!hosted) return c.notFound();
      if (hosted instanceof Response) return hosted;
      internalToken = hosted.token;
      return handleKiloFacadeRequest({
        request: c.req.raw,
        env: c.env,
        userId: hosted.userId,
        authToken: hosted.token,
      });
    });
    for (const path of ['/trpc/listHostedWorkspaces?input=%7B%7D', '/kilo/session']) {
      internalToken = undefined;
      const response = await app.request(
        path,
        { headers: { authorization: `Bearer ${bearer}` } },
        env
      );
      expect(response.status, path).toBe(200);
      const derived = z.string().min(1).parse(internalToken);
      expect(derived).not.toBe(bearer);
      expect(await response.text()).not.toContain(derived);
      expect(JSON.stringify([...response.headers])).not.toContain(derived);
      const verified = await verifyKiloTokenForPolicy(derived, 'synthetic-legacy-secret', {
        audience: 'cloud-agent-next',
        mode: 'required',
      });
      expect(verified.claims).toMatchObject({ kiloUserId: claims.sub, credentialExchange: false });
    }
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('refuses incorrect hosted scope, method, batch, client, and a revoked session before lookup', async () => {
    const read = await mint({ client_id: 'kilo-cli' });
    const write = await mint({ client_id: 'kilo-cli', scope: 'cloud-agent-next:sessions.write' });
    const revoked = await mint({ client_id: 'kilo-cli', sid: FIXTURE_REVOKED_SESSION });
    for (const [token, path, method, status] of [
      [read, '/trpc/createHostedWorkspace', 'POST', 403],
      [write, '/trpc/deleteWorktree', 'POST', 403],
      [read, '/trpc/listHostedWorkspaces', 'POST', 403],
      [read, '/trpc/listHostedWorkspaces?batch=1', 'GET', 403],
      [read, '/trpc/listHostedWorkspaces,getSession?batch=1', 'GET', 403],
      [read, '/trpc/getSession', 'GET', 403],
      [await mint(), '/trpc/listHostedWorkspaces', 'GET', 401],
      [revoked, '/trpc/listHostedWorkspaces', 'GET', 401],
    ] as const) {
      const { response, internalToken } = await request(token, { path, method });
      expect(response.status, `${method} ${path}`).toBe(status);
      expect(internalToken).toBeUndefined();
    }
    expect(findKiloUserPepper).not.toHaveBeenCalled();
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('admits hosted personal send and turn result only under their own scope', async () => {
    const read = await mint({ client_id: 'kilo-cli' });
    const write = await mint({ client_id: 'kilo-cli', scope: 'cloud-agent-next:sessions.write' });
    const boundWrite = await mint({
      client_id: 'kilo-cli',
      scope: 'cloud-agent-next:sessions.write',
      org: '11111111-1111-4111-8111-111111111111',
    });
    for (const [token, path, method, status] of [
      [write, '/trpc/send', 'POST', 200],
      [read, '/trpc/send', 'POST', 403],
      [boundWrite, '/trpc/send', 'POST', 403],
      [read, '/trpc/getHostedTurnResult?input=%7B%7D', 'GET', 200],
      [write, '/trpc/getHostedTurnResult?input=%7B%7D', 'GET', 403],
      [boundWrite, '/trpc/getHostedTurnResult?input=%7B%7D', 'GET', 403],
    ] as const) {
      const { response, internalToken } = await request(token, { path, method });
      expect(response.status, `${method} ${path}`).toBe(status);
      if (status === 200) expect(internalToken).toBeDefined();
      else expect(internalToken).toBeUndefined();
    }
  });

  it('refuses an organization request on the personal send and turn-result routes', async () => {
    const organization = '11111111-1111-4111-8111-111111111111';
    const personalWrite = await mint({
      client_id: 'kilo-cli',
      scope: 'cloud-agent-next:sessions.write',
    });
    const boundWrite = await mint({
      client_id: 'kilo-cli',
      scope: 'cloud-agent-next:sessions.write',
      org: organization,
    });
    for (const [token, path, method] of [
      [personalWrite, '/trpc/send', 'POST'],
      [personalWrite, '/trpc/getHostedTurnResult?input=%7B%7D', 'GET'],
      [boundWrite, '/trpc/send', 'POST'],
      [boundWrite, '/trpc/getHostedTurnResult?input=%7B%7D', 'GET'],
    ] as const) {
      const { response, internalToken } = await request(token, {
        path,
        method,
        headers: { 'x-kilocode-organizationid': organization },
      });
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(internalToken).toBeUndefined();
    }
    expect(findKiloUserPepper).not.toHaveBeenCalled();
  });

  it('logs a fixed label for a refused unknown path that carries an id', async () => {
    const token = await mint({ client_id: 'kilo-cli', scope: 'cloud-agent-next:sessions.write' });
    const id = `ses_${crypto.randomUUID()}`;
    const app = new Hono<HonoContext>();
    app.all('*', async c => {
      const hosted = await hostedCliAuth(c, new URL(c.req.url));
      return hosted instanceof Response ? hosted : c.notFound();
    });
    const response = await app.request(
      `/kilo/session/${id}/unknown`,
      { method: 'POST', headers: { authorization: `Bearer ${token}` } },
      {
        HYPERDRIVE: { connectionString: 'postgres://fixture' },
        USER_BEARER_ACCEPT: 'uts-only',
        ENVIRONMENT: 'development',
        UTS_FEED: (await fixture).feed,
      } as Env
    );
    expect(response.status).toBe(403);
    expect(logger.withTags).toHaveBeenCalledWith({ path: 'unknown' });
    expect(logger.withFields).toHaveBeenCalledWith({
      event: 'cloud_agent_next_hosted_cli_refused',
      operation: 'unknown',
      reason: 'operation_not_permitted',
    });
    const logged = JSON.stringify([
      vi.mocked(logger.withTags).mock.calls,
      vi.mocked(logger.withFields).mock.calls,
      vi.mocked(logger.warn).mock.calls,
    ]);
    expect(logged).not.toContain(id);
    expect(logged).not.toContain('/kilo/session');
  });

  it('keeps a lookup outage retryable and admits the next request without changing credentials', async () => {
    const token = await mint({ client_id: 'kilo-cli', scope: 'cloud-agent-next:sessions.write' });
    vi.mocked(findKiloUserPepper).mockRejectedValueOnce(new Error('synthetic database outage'));
    const operation = { path: '/trpc/refreshHostedWorkspacePullRequest', method: 'POST' };
    const refused = await request(token, operation);
    expect(refused.response.status).toBe(503);
    expect(refused.internalToken).toBeUndefined();
    const retried = await request(token, operation);
    expect(retried.response.status).toBe(200);
    expect(await retried.response.json()).toEqual({ userId: claims.sub, hasToken: true });
  });

  it('carries only a token-bound organization into hosted operations', async () => {
    const organization = '11111111-1111-4111-8111-111111111111';
    const other = '22222222-2222-4222-8222-222222222222';
    const personal = await mint({ client_id: 'kilo-cli' });
    const bound = await mint({ client_id: 'kilo-cli', org: organization });
    const path = '/trpc/listHostedWorkspaces';
    for (const [token, header, status] of [
      [personal, organization, 403],
      [bound, undefined, 403],
      [bound, other, 403],
      [bound, 'not-an-organization', 400],
    ] as const) {
      const headers: Record<string, string> =
        header === undefined ? {} : { 'x-kilocode-organizationid': header };
      const { response, internalToken } = await request(token, { path, headers });
      expect(response.status, `${header}`).toBe(status);
      expect(internalToken).toBeUndefined();
    }
    expect(findKiloUserPepper).not.toHaveBeenCalled();

    const admitted = await request(bound, {
      path,
      headers: { 'x-kilocode-organizationid': organization.toUpperCase() },
    });
    expect(admitted.response.status).toBe(200);
    const verified = await verifyKiloTokenForPolicy(
      z.string().min(1).parse(admitted.internalToken),
      'synthetic-legacy-secret',
      { audience: 'cloud-agent-next', mode: 'required' }
    );
    expect(verified.claims).toMatchObject({ kiloUserId: claims.sub, organizationId: organization });

    const unbound = await request(personal, { path });
    expect(unbound.response.status).toBe(200);
    const personalClaims = await verifyKiloTokenForPolicy(
      z.string().min(1).parse(unbound.internalToken),
      'synthetic-legacy-secret',
      { audience: 'cloud-agent-next', mode: 'required' }
    );
    expect(personalClaims.claims).not.toHaveProperty('organizationId');
  });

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

  it('keeps the legacy status and body for a UTS-shaped bearer with a malformed org header when UTS is off', async () => {
    vi.mocked(validateKiloToken).mockResolvedValue({
      success: true,
      userId: 'legacy',
      token: 'legacy',
    });
    const token = await mint();
    for (const mode of [undefined, 'legacy-only']) {
      const { response } = await request(token, {
        headers: { 'x-kilocode-organizationid': 'not-an-organization' },
        overrides: { USER_BEARER_ACCEPT: mode },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ userId: 'legacy', hasToken: true });
    }
    expect(validateKiloToken).toHaveBeenCalledTimes(2);
  });

  it('admits only a scoped identity without reading NEXTAUTH_SECRET or doing warm feed I/O', async () => {
    const token = await mint();
    const { calls } = await fixture;
    const cold = await request(token);
    expect(cold.response.status).toBe(200);
    expect(await cold.response.json()).toEqual({
      scoped: claims.sub,
      userId: claims.sub,
      hasToken: false,
    });
    expect(cold.secret.get).not.toHaveBeenCalled();
    const before = { ...calls };
    expect((await request(token)).response.status).toBe(200);
    expect(calls).toEqual(before);
    expect(findKiloUserPepper).toHaveBeenCalledWith('postgres://fixture', claims.sub);
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<FixtureClaims>, number]>([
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
    expect(await response.json()).toEqual({
      scoped: claims.sub,
      userId: claims.sub,
      hasToken: false,
    });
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

  it('opts in only an exact message-result GET with its own personal scope', async () => {
    const path = '/trpc/getMessageResult';
    const overrides = { UTS_MESSAGE_RESULT_READ_ACCEPT: 'true' };
    const token = await mint({ scope: 'cloud-agent-next:message-result.read' });
    expect((await request(token, { path })).response.status).toBe(401);
    expect((await request(token, { path, method: 'POST', overrides })).response.status).toBe(401);
    expect((await request(token, { path: `${path},getSession`, overrides })).response.status).toBe(
      401
    );
    vi.mocked(validateKiloToken).mockClear();
    expect((await request(await mint(), { path, overrides })).response.status).toBe(403);
    const orgToken = await mint({
      scope: 'cloud-agent-next:message-result.read',
      org: '11111111-1111-4111-8111-111111111111',
    });
    expect((await request(orgToken, { path, overrides })).response.status).toBe(403);
    expect((await request(token)).response.status).toBe(403);
    const { response, secret } = await request(token, { path, overrides });
    expect(await response.json()).toEqual({
      scoped: claims.sub,
      userId: claims.sub,
      hasToken: false,
    });
    expect(secret.get).not.toHaveBeenCalled();
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('refuses a personal message-result read that names an organization', async () => {
    const path = '/trpc/getMessageResult';
    const overrides = { UTS_MESSAGE_RESULT_READ_ACCEPT: 'true' };
    const token = await mint({ scope: 'cloud-agent-next:message-result.read' });
    const headers = { 'x-kilocode-organizationid': '11111111-1111-4111-8111-111111111111' };
    expect((await request(token, { path, overrides, headers })).response.status).toBe(403);
  });

  it('admits a personal history page only under its own hydration scope', async () => {
    const path = '/trpc/getSessionMessagesPage';
    const overrides = { UTS_SESSION_HISTORY_HYDRATE_ACCEPT: 'true' };
    const token = await mint({ scope: 'cloud-agent-next:session-history.hydrate' });
    expect((await request(token, { path })).response.status).toBe(401);
    expect((await request(token, { path, method: 'POST', overrides })).response.status).toBe(401);
    vi.mocked(validateKiloToken).mockClear();
    // Neither a passive read grant nor the message-result scope reaches hydration.
    expect((await request(await mint(), { path, overrides })).response.status).toBe(403);
    const resultToken = await mint({ scope: 'cloud-agent-next:message-result.read' });
    expect((await request(resultToken, { path, overrides })).response.status).toBe(403);
    const orgToken = await mint({
      scope: 'cloud-agent-next:session-history.hydrate',
      org: '11111111-1111-4111-8111-111111111111',
    });
    expect((await request(orgToken, { path, overrides })).response.status).toBe(403);
    const headers = { 'x-kilocode-organizationid': '11111111-1111-4111-8111-111111111111' };
    expect((await request(token, { path, overrides, headers })).response.status).toBe(403);
    const { response, secret } = await request(token, { path, overrides });
    expect(await response.json()).toEqual({
      scoped: claims.sub,
      userId: claims.sub,
      hasToken: false,
    });
    expect(secret.get).not.toHaveBeenCalled();
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('dispatches by the token tenant when both message-result switches are on', async () => {
    const path = '/trpc/getMessageResult';
    const overrides = {
      UTS_MESSAGE_RESULT_READ_ACCEPT: 'true',
      UTS_ORG_MESSAGE_RESULT_READ_ACCEPT: 'true',
    };
    const organization = '11111111-1111-4111-8111-111111111111';
    const personal = await mint({ scope: 'cloud-agent-next:message-result.read' });
    const personalAnswer = await request(personal, { path, overrides });
    expect(await personalAnswer.response.json()).toEqual({
      scoped: claims.sub,
      userId: claims.sub,
      hasToken: false,
    });
    // A personal scope never reaches the organization route, nor the reverse.
    const wrongPersonal = await mint({
      scope: 'cloud-agent-next:message-result.read',
      org: organization,
    });
    expect((await request(wrongPersonal, { path, overrides })).response.status).toBe(403);
    const wrongOrg = await mint({ scope: 'cloud-agent-next:org-message-result.read' });
    expect((await request(wrongOrg, { path, overrides })).response.status).toBe(403);
    const orgToken = await mint({
      scope: 'cloud-agent-next:org-message-result.read',
      org: organization,
    });
    const orgAnswer = await request(orgToken, { path, overrides });
    expect(await orgAnswer.response.json()).toEqual({
      scoped: claims.sub,
      organization,
      userId: claims.sub,
      hasToken: false,
    });
  });

  it('opts in only an exact preview-options GET with its own personal scope', async () => {
    const path = '/trpc/getPreviewOptions';
    const overrides = { UTS_PREVIEW_OPTIONS_READ_ACCEPT: 'true' };
    const token = await mint({ scope: 'cloud-agent-next:preview-options.read' });
    expect((await request(token, { path })).response.status).toBe(401);
    expect((await request(token, { path, method: 'POST', overrides })).response.status).toBe(401);
    expect((await request(token, { path: `${path},getSession`, overrides })).response.status).toBe(
      401
    );
    vi.mocked(validateKiloToken).mockClear();
    expect((await request(await mint(), { path, overrides })).response.status).toBe(403);
    const orgToken = await mint({
      scope: 'cloud-agent-next:preview-options.read',
      org: '11111111-1111-4111-8111-111111111111',
    });
    expect((await request(orgToken, { path, overrides })).response.status).toBe(403);
    expect((await request(token)).response.status).toBe(403);
    const { response, secret } = await request(token, { path, overrides });
    expect(await response.json()).toEqual({
      scoped: claims.sub,
      userId: claims.sub,
      hasToken: false,
    });
    expect(secret.get).not.toHaveBeenCalled();
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('adds only the opted-in preparation GET using the same live personal reader policy', async () => {
    const path = '/trpc/getPreparationAttempts';
    const token = await mint();
    const overrides = { UTS_PREPARATION_READ_ACCEPT: 'true' };
    expect((await request(token, { path })).response.status).toBe(401);
    const { response, secret } = await request(token, { path, overrides });
    expect(await response.json()).toEqual({
      scoped: claims.sub,
      userId: claims.sub,
      hasToken: false,
    });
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

  async function metadata(overrides: Partial<Env> = {}) {
    const app = new Hono<HonoContext>();
    app.get('/metadata', sessionReaderResourceMetadata);
    const response = await app.request('/metadata', {}, {
      USER_BEARER_ACCEPT: 'legacy-and-uts',
      ENVIRONMENT: 'development',
      UTS_FEED: (await fixture).feed,
      ...overrides,
    } as Env);
    return { response, body: (await response.json()) as { scopes_supported: string[] } };
  }

  it('advertises only the operation scopes whose dispatch is enabled', async () => {
    const { response, body } = await metadata();
    expect(response.status).toBe(200);
    expect(body.scopes_supported).toEqual(['cloud-agent-next:sessions.read']);
  });

  it('adds the pending-interactions scope only when that dispatch is on', async () => {
    const { body } = await metadata({ UTS_PENDING_INTERACTIONS_READ_ACCEPT: 'true' });
    expect(body.scopes_supported.sort()).toEqual([
      'cloud-agent-next:pending-interactions.read',
      'cloud-agent-next:sessions.read',
    ]);
  });

  it('adds the message-result scope only when that dispatch is on', async () => {
    const { body } = await metadata({ UTS_MESSAGE_RESULT_READ_ACCEPT: 'true' });
    expect(body.scopes_supported.sort()).toEqual([
      'cloud-agent-next:message-result.read',
      'cloud-agent-next:sessions.read',
    ]);
  });

  it('adds the preview-options scope only when that dispatch is on', async () => {
    const { body } = await metadata({ UTS_PREVIEW_OPTIONS_READ_ACCEPT: 'true' });
    expect(body.scopes_supported.sort()).toEqual([
      'cloud-agent-next:preview-options.read',
      'cloud-agent-next:sessions.read',
    ]);
  });

  it('takes the organization route for a named organization and carries it into the read', async () => {
    const organization = '11111111-1111-4111-8111-111111111111';
    const token = await mint({ org: organization });
    const { response } = await request(token, {
      headers: { 'x-kilocode-organizationid': organization.toUpperCase() },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      scoped: claims.sub,
      organization,
      hasToken: false,
    });
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('refuses an organization the token does not name', async () => {
    const token = await mint({ org: '11111111-1111-4111-8111-111111111111' });
    const { response } = await request(token, {
      headers: { 'x-kilocode-organizationid': '22222222-2222-4222-8222-222222222222' },
    });
    expect(response.status).toBe(403);
    expect(findKiloUserPepper).not.toHaveBeenCalled();
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('refuses a personal token when the request names an organization', async () => {
    const token = await mint();
    const { response } = await request(token, {
      headers: { 'x-kilocode-organizationid': '22222222-2222-4222-8222-222222222222' },
    });
    expect(response.status).toBe(403);
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('does not admit a control token on an operation the Worker does not serve', async () => {
    const token = await mint();
    const { response, secret } = await request(token, { path: '/trpc/start', method: 'POST' });
    expect(response.status).toBe(401);
    expect(findKiloUserPepper).not.toHaveBeenCalled();
    expect(secret.get).not.toHaveBeenCalled();
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('refuses an ungated UTS credential before reading the legacy secret', async () => {
    const token = await mint();
    const { response, secret } = await request(token, { path: '/trpc/getMessageResult' });
    expect(response.status).toBe(401);
    expect(secret.get).not.toHaveBeenCalled();
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('enforces uts-only before the legacy verifier', async () => {
    vi.mocked(validateKiloToken).mockResolvedValue({
      success: true,
      userId: 'legacy',
      token: 'legacy',
    });
    const { response, secret } = await request('legacy', {
      overrides: { USER_BEARER_ACCEPT: 'uts-only' },
    });
    expect(response.status).toBe(401);
    expect(secret.get).not.toHaveBeenCalled();
    expect(validateKiloToken).not.toHaveBeenCalled();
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

  it.each([
    [
      'deleteSession',
      'cloud-agent-next:sessions.delete',
      'UTS_SESSION_DELETE_ACCEPT',
      'sessionDeleteUserId',
      'deleteHostedWorkspaceSession',
    ],
    [
      'deleteHostedWorkspaceSession',
      'cloud-agent-next:hosted-workspace-sessions.delete-personal',
      'UTS_HOSTED_WORKSPACE_DELETE_ACCEPT',
      'hostedDeleteUserId',
      'deleteSession',
    ],
  ] as const)(
    'admits only the opted-in %s POST for the personal browser',
    async (route, scope, flag, identity, otherRoute) => {
      const path = `/trpc/${route}`;
      const options = { path, method: 'POST', overrides: { [flag]: 'true' } };
      const token = await mint({ scope });
      const { response, secret } = await request(token, options);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ [identity]: claims.sub, hasToken: false });
      expect(secret.get).not.toHaveBeenCalled();

      for (const invalid of [
        { scope: 'cloud-agent-next:sessions.read' },
        { scope, org: '11111111-1111-4111-8111-111111111111' },
      ]) {
        expect((await request(await mint(invalid), options)).response.status).toBe(403);
      }
      expect(validateKiloToken).not.toHaveBeenCalled();

      for (const refused of [
        { ...options, overrides: {} },
        { ...options, overrides: { [flag]: 'true', USER_BEARER_ACCEPT: 'legacy-only' } },
        { ...options, method: 'GET' },
        { ...options, path: `${path}/` },
        { ...options, path: `${path}?batch=1` },
        { ...options, path: `${path},${otherRoute}?batch=1` },
        { ...options, path: `/trpc/${otherRoute}` },
      ]) {
        expect((await request(token, refused)).response.status).toBe(401);
      }

      vi.mocked(validateKiloToken).mockResolvedValue({
        success: true,
        userId: 'legacy',
        token: 'legacy',
      });
      for (const overrides of [{}, options.overrides]) {
        const legacy = await request('legacy', { ...options, overrides });
        expect(await legacy.response.json()).toEqual({ userId: 'legacy', hasToken: true });
      }
    }
  );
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
      { UTS_WORKTREE_CHAT_ACCEPT: 'true' },
      ['cloud-agent-next:sessions.read', 'cloud-agent-next:worktrees.chat.create'],
    ],
    [{ UTS_WORKTREE_CHAT_ACCEPT: 'false' }, ['cloud-agent-next:sessions.read']],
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

describe('UTS kilo-api forwarded-grant admission', () => {
  const fixture = utsFixture;
  const readClaims = {
    aud: 'kilo-api',
    scope: 'kilo-api:cloud-agent.sessions.read',
    sub: 'extension-user',
    client_id: 'kilo-extension',
  };
  const writeClaims = { ...readClaims, scope: 'kilo-api:cloud-agent.sessions.write' };
  const mint = async (overrides: Partial<FixtureClaims> = {}) =>
    (await fixture).mint({ ...readClaims, ...overrides });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateKiloToken).mockResolvedValue({ success: false, error: 'Invalid token' });
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
  });

  it('admits the personal history hydrator only under its own signed scope and switch', async () => {
    const hydrate = await mint({
      scope: 'kilo-api:cloud-agent.session-history.hydrate',
      client_id: 'kilo-mobile',
    });
    expect(
      (
        await request(hydrate, {
          path: '/trpc/getSessionMessagesPage',
          acceptHistoryHydrate: true,
        })
      ).status
    ).toBe(200);
    // The passive read scope never selects the effectful hydrator.
    expect(
      (
        await request(await mint(), {
          path: '/trpc/getSessionMessagesPage',
          acceptHistoryHydrate: true,
        })
      ).status
    ).toBe(403);
    // The switch off refuses the same signed hydrate token.
    expect((await request(hydrate, { path: '/trpc/getSessionMessagesPage' })).status).toBe(401);
  });

  it('refuses an organization-bearing hydrate token', async () => {
    const hydrate = await mint({
      scope: 'kilo-api:cloud-agent.session-history.hydrate',
      client_id: 'kilo-mobile',
      org: '22222222-2222-4222-8222-222222222222',
    });
    expect(
      (
        await request(hydrate, {
          path: '/trpc/getSessionMessagesPage',
          acceptHistoryHydrate: true,
        })
      ).status
    ).toBe(403);
  });

  async function request(
    token: string,
    {
      path = '/trpc/getSession',
      method = 'GET',
      headers = {},
      acceptBotGrants = false,
      acceptHistoryHydrate = false,
    }: {
      path?: string;
      method?: string;
      headers?: Record<string, string>;
      acceptBotGrants?: boolean;
      acceptHistoryHydrate?: boolean;
    } = {}
  ) {
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', authMiddleware);
    app.all('/trpc/*', c =>
      c.json({
        scoped: c.get('utsSessionReaderUserId'),
        userId: c.get('userId'),
        organization: c.get('utsSessionReaderOrganizationId'),
        hasToken: c.get('authToken') !== undefined,
      })
    );
    const pending: Promise<unknown>[] = [];
    const response = await app.request(
      path,
      { method, headers: { authorization: `Bearer ${token}`, ...headers } },
      {
        NEXTAUTH_SECRET: { get: async () => 'synthetic-legacy-secret' },
        HYPERDRIVE: { connectionString: 'postgres://fixture' },
        USER_BEARER_ACCEPT: 'legacy-and-uts',
        UTS_PREPARATION_READ_ACCEPT: 'true',
        UTS_KILO_API_WRITE_ACCEPT: 'true',
        UTS_BOT_WORK_GRANT_ACCEPT: acceptBotGrants ? 'true' : undefined,
        UTS_SESSION_HISTORY_HYDRATE_ACCEPT: acceptHistoryHydrate ? 'true' : undefined,
        ENVIRONMENT: 'development',
        UTS_FEED: (await fixture).feed,
      } as Env,
      {
        waitUntil: promise => void pending.push(promise),
        props: {},
        passThroughOnException() {},
      }
    );
    await Promise.allSettled(pending);
    return response;
  }

  it('admits a read grant on the session read and never a legacy token', async () => {
    const response = await request(await mint());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      scoped: readClaims.sub,
      userId: readClaims.sub,
      hasToken: false,
    });
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'admits only a write grant on each write procedure (bot receiver active=%s)',
    async acceptBotGrants => {
      const write = await mint(writeClaims);
      const read = await mint();
      for (const path of [
        'initiateFromKilocodeSessionV2',
        'sendMessageV2',
        'answerQuestion',
        'answerPermission',
        'interruptSession',
        'rejectQuestion',
      ]) {
        const options = { path: `/trpc/${path}`, method: 'POST', acceptBotGrants };
        const admitted = await request(write, options);
        expect(admitted.status, path).toBe(200);
        await expect(admitted.json()).resolves.toMatchObject({ scoped: readClaims.sub });
        expect((await request(read, options)).status, path).toBe(403);
      }
    }
  );

  it('lets a write grant prepare a session and no read grant, without the write bearer', async () => {
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', authMiddleware);
    app.all('/trpc/*', c =>
      c.json({
        userId: c.get('userId'),
        write: c.get('utsWriteBearer') !== undefined,
        prepare: c.get('utsPrepareBearer') !== undefined,
      })
    );
    const ask = async (token: string) =>
      app.request(
        '/trpc/prepareSession',
        { method: 'POST', headers: { authorization: `Bearer ${token}` } },
        {
          NEXTAUTH_SECRET: { get: async () => 'synthetic-legacy-secret' },
          HYPERDRIVE: { connectionString: 'postgres://fixture' },
          USER_BEARER_ACCEPT: 'legacy-and-uts',
          UTS_KILO_API_WRITE_ACCEPT: 'true',
          ENVIRONMENT: 'development',
          UTS_FEED: (await fixture).feed,
        } as Env,
        { waitUntil: () => {}, props: {}, passThroughOnException() {} }
      );

    const write = await ask(await mint(writeClaims));
    expect(write.status).toBe(200);
    expect(await write.json()).toEqual({
      userId: writeClaims.sub,
      write: false,
      prepare: true,
    });

    expect((await ask(await mint())).status).toBe(403);
  });

  it('lets a write grant use the model lookup but not preparation history', async () => {
    const write = await mint(writeClaims);
    expect((await request(write, { path: '/trpc/getSession' })).status).toBe(200);
    // The read does not widen to another read procedure.
    expect((await request(write, { path: '/trpc/getPreparationAttempts' })).status).toBe(403);
    expect((await request(write, { path: '/trpc/listWorkspaceArtifacts' })).status).toBe(401);
  });

  it('keeps the audiences isolated', async () => {
    const cloudAgentNext = await mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.write',
      client_id: 'kilo-web',
    });
    expect(
      [401, 403].includes(
        (await request(cloudAgentNext, { path: '/trpc/sendMessageV2', method: 'POST' })).status
      )
    ).toBe(true);
    const kiloApiOnUndispatched = await mint();
    expect(
      (await request(kiloApiOnUndispatched, { path: '/trpc/listWorkspaceArtifacts' })).status
    ).toBe(401);
  });

  it('carries a personal grant to the header organization and refuses a mismatched signed one', async () => {
    const organization = '22222222-2222-4222-8222-222222222222';
    const personal = await request(await mint(), {
      headers: { 'x-kilocode-organizationid': organization },
    });
    expect(personal.status).toBe(200);
    expect(await personal.json()).toEqual({
      scoped: readClaims.sub,
      userId: readClaims.sub,
      organization,
      hasToken: false,
    });

    const other = '33333333-3333-4333-8333-333333333333';
    const signed = await mint({ org: organization });
    expect(
      (
        await request(signed, {
          headers: { 'x-kilocode-organizationid': other },
        })
      ).status
    ).toBe(403);
    const noHeader = await request(signed);
    expect(noHeader.status).toBe(200);
    expect(await noHeader.json()).toMatchObject({ organization });
  });

  it('refuses a blocked account after the gate', async () => {
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: true });
    expect((await request(await mint())).status).toBe(401);
  });
});

describe('hosted event stream', () => {
  async function openStream(sid: string, frames: string[]) {
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
    const fixture = await utsFixture;
    const token = await fixture.mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      sid,
    });
    const cancelled = vi.fn();
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
      },
      cancel: cancelled,
    });
    const app = new Hono<HonoContext>();
    app.get('/kilo/event', async c => {
      const hosted = await hostedCliAuth(c, new URL(c.req.url));
      if (hosted instanceof Response) return hosted;
      if (!hosted?.bindStream) return c.notFound();
      return hosted.bindStream(
        new Response(upstream, { headers: { 'Content-Type': 'text/event-stream' } })
      );
    });
    const response = await app.request(
      '/kilo/event',
      { headers: { Authorization: `Bearer ${token}` } },
      {
        NEXTAUTH_SECRET: { get: async () => 'synthetic-legacy-secret' },
        HYPERDRIVE: { connectionString: 'postgres://fixture' },
        USER_BEARER_ACCEPT: 'uts-only',
        ENVIRONMENT: 'development',
        UTS_FEED: fixture.feed,
      } as Env
    );
    expect(response.status).toBe(200);
    if (!response.body) throw new Error('Expected a stream');
    return { fixture, cancelled, reader: response.body.getReader() };
  }

  it('closes when its session is revoked', async () => {
    const sid = crypto.randomUUID();
    const { fixture, cancelled, reader } = await openStream(sid, ['data: connected\n\n']);
    try {
      expect(await reader.read()).toMatchObject({ done: false });
      await fixture.setRevokedSessions([sid]);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 31_000);
      expect(await reader.read()).toMatchObject({ done: true });
      expect(cancelled).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await reader.cancel();
    }
  });

  it('delivers no frame once the revocation feed is unreachable for over 60 seconds', async () => {
    const { fixture, cancelled, reader } = await openStream(crypto.randomUUID(), [
      'data: connected\n\n',
      'data: refreshed\n\n',
      'data: stale\n\n',
    ]);
    const decoder = new TextDecoder();
    const start = Date.now();
    try {
      expect(decoder.decode((await reader.read()).value)).toBe('data: connected\n\n');
      vi.useFakeTimers({ toFake: ['Date'] });
      // Well inside the token lifetime: a reachable feed refreshes and the stream continues.
      vi.setSystemTime(start + 120_000);
      expect(decoder.decode((await reader.read()).value)).toBe('data: refreshed\n\n');
      fixture.setAvailable(false);
      vi.setSystemTime(start + 181_000);
      expect(await reader.read()).toMatchObject({ done: true });
      expect(cancelled).toHaveBeenCalledOnce();
    } finally {
      fixture.setAvailable(true);
      vi.useRealTimers();
      await reader.cancel();
    }
  });
});

/**
 * The real Worker HTTP route: the exact `authMiddleware` then the exact tRPC router. The scoped
 * context carries no legacy `authToken`, so a handler that required one would fail here.
 */
describe('scoped preview options over the real Worker HTTP route', () => {
  const fixture = utsFixture;
  const sessionId = 'workspace_55555555-5555-4555-8555-555555555555';
  const organization = '11111111-1111-4111-8111-111111111111';

  const mintScoped = async () =>
    (await fixture).mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:preview-options.read',
      sub: 'current-app-user',
      client_id: 'kilo-web',
    });

  function previewRequest(token: string, input: unknown, method = 'GET') {
    const body = JSON.stringify(input);
    const url = new URL('https://worker.test/trpc/getPreviewOptions');
    if (method === 'GET') url.searchParams.set('input', body);
    return new Request(url, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(method === 'GET' ? {} : { body }),
    });
  }

  async function app() {
    const server = new Hono<HonoContext>();
    server.use('/trpc/*', authMiddleware);
    server.use(
      '/trpc/*',
      trpcServer({
        router: appRouter,
        endpoint: '/trpc',
        createContext: createTrpcContext,
      })
    );
    return server;
  }

  async function env(overrides: Partial<Env> = {}) {
    return {
      USER_BEARER_ACCEPT: 'legacy-and-uts',
      ENVIRONMENT: 'development',
      UTS_FEED: (await fixture).feed,
      UTS_PREVIEW_OPTIONS_READ_ACCEPT: 'true',
      PREVIEW_HOST_SUFFIX: 'preview.test',
      HYPERDRIVE: { connectionString: 'postgres://fixture' },
      ...overrides,
    } as unknown as Env;
  }

  beforeEach(() => {
    vi.mocked(validateKiloToken).mockResolvedValue({ success: false, error: 'Invalid token' });
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
  });

  it('answers a personal preview target for a scoped-only context', async () => {
    const res = await (
      await app()
    ).fetch(previewRequest(await mintScoped(), { cloudAgentSessionId: sessionId }), await env());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { data: { enabled: boolean; hostTemplate?: string } };
    };
    expect(body.result.data.enabled).toBe(true);
    expect(body.result.data.hostTemplate).toMatch(
      /^p\{port\}-55555555555545558555555555555555\.preview\.test$/
    );
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('refuses an organization input with the same scoped credential', async () => {
    const res = await (
      await app()
    ).fetch(
      previewRequest(await mintScoped(), {
        cloudAgentSessionId: sessionId,
        organizationId: organization,
      }),
      await env()
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { data: { code: string } } };
    expect(body.error.data.code).toBe('FORBIDDEN');
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('refuses the scoped bearer before the handler when the Worker flag is off', async () => {
    const res = await (
      await app()
    ).fetch(
      previewRequest(await mintScoped(), { cloudAgentSessionId: sessionId }),
      await env({ UTS_PREVIEW_OPTIONS_READ_ACCEPT: undefined })
    );
    expect(res.status).toBe(401);
  });

  it('refuses a null live pepper on the worktree-chat route before any session write', async () => {
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
    const createSessionForCloudAgent = vi.fn();
    const now = Math.floor(Date.now() / 1000);
    const token = await (
      await fixture
    ).mint({
      aud: 'cloud-agent-next',
      scope: WORKTREE_CHAT_SCOPE,
      sub: 'current-app-user',
      client_id: 'kilo-web',
      iat: now,
      exp: now + 240,
    });
    const res = await (
      await app()
    ).fetch(
      new Request('https://worker.test/trpc/createWorktreeChat', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
      await env({
        UTS_WORKTREE_CHAT_ACCEPT: 'true',
        SESSION_INGEST: {
          createSessionForCloudAgent,
        } as unknown as Env['SESSION_INGEST'],
      })
    );
    expect(res.status).toBe(401);
    expect(createSessionForCloudAgent).not.toHaveBeenCalled();
  });
});

describe('UTS worktree-chat browser admission', () => {
  const fixture = utsFixture;
  const organization = '11111111-1111-4111-8111-111111111111';
  const otherOrganization = '22222222-2222-4222-8222-222222222222';
  const claims = {
    aud: 'cloud-agent-next',
    scope: WORKTREE_CHAT_SCOPE,
    sub: 'worktree-owner',
    client_id: 'kilo-web',
  };
  const mint = async (overrides: Partial<FixtureClaims> = {}) => {
    // The registry caps this scope at 300 s; the fixture's default 600 s lifetime would be refused.
    const iat = Math.floor(Date.now() / 1000);
    return (await fixture).mint({ ...claims, iat, exp: iat + 240, ...overrides });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateKiloToken).mockResolvedValue({ success: false, error: 'Invalid token' });
    vi.mocked(findKiloUserPepper).mockResolvedValue({
      pepper: 'worktree-pepper',
      blocked: false,
    });
  });

  async function request(
    token: string,
    {
      path = '/trpc/createWorktreeChat',
      method = 'POST',
      headers = {},
      overrides = {},
    }: {
      path?: string;
      method?: string;
      headers?: Record<string, string>;
      overrides?: Partial<Env>;
    } = {}
  ) {
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', authMiddleware);
    app.all('/trpc/*', c => {
      const admission = c.get('worktreeChatAdmission');
      return c.json({
        userId: c.get('userId'),
        token: c.get('authToken'),
        admission:
          admission === undefined
            ? undefined
            : { userId: admission.userId, organizationId: admission.organizationId },
      });
    });
    const pending: Promise<unknown>[] = [];
    const env = {
      NEXTAUTH_SECRET: 'synthetic-legacy-secret',
      HYPERDRIVE: { connectionString: 'postgres://fixture' },
      USER_BEARER_ACCEPT: 'legacy-and-uts',
      ENVIRONMENT: 'development',
      UTS_FEED: (await fixture).feed,
      UTS_WORKTREE_CHAT_ACCEPT: 'true',
      ...overrides,
    } as Env;
    const response = await app.request(
      path,
      { method, headers: { authorization: `Bearer ${token}`, ...headers } },
      env,
      {
        waitUntil: promise => void pending.push(promise),
        props: {},
        passThroughOnException() {},
      }
    );
    await Promise.allSettled(pending);
    return { response, body: (await response.json()) as Record<string, unknown> };
  }

  it('passes the personal identity through without minting any bearer', async () => {
    const token = await mint();
    const { response, body } = await request(token);
    expect(response.status).toBe(200);
    expect(body.userId).toBe(claims.sub);
    expect(body.admission).toEqual({ userId: claims.sub, organizationId: null });
    // The reported defect: a captured Worker-internal bearer would have authorized other
    // procedures. The admission is not a credential and no such bearer exists.
    expect(body.token).toBeUndefined();
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('binds the named organization on the admission', async () => {
    const token = await mint({ org: organization });
    const { response, body } = await request(token, {
      headers: { 'x-kilocode-organizationid': organization },
    });
    expect(response.status).toBe(200);
    expect(body.admission).toEqual({ userId: claims.sub, organizationId: organization });
    expect(body.token).toBeUndefined();
  });

  it('refuses wrong, missing and extra organizations and a different scope', async () => {
    const personal = await mint();
    const bound = await mint({ org: organization });
    const read = await mint({ scope: 'cloud-agent-next:sessions.read' });
    const revoked = await mint({ sid: FIXTURE_REVOKED_SESSION });
    const blocked = await mint({ sub: FIXTURE_BLOCKED_SUBJECT });
    const longLived = await mint({ exp: Math.floor(Date.now() / 1000) + 600 });
    for (const [token, headers, status] of [
      [personal, { 'x-kilocode-organizationid': organization }, 403],
      [bound, {}, 403],
      [bound, { 'x-kilocode-organizationid': otherOrganization }, 403],
      [read, {}, 403],
      [revoked, {}, 401],
      [blocked, {}, 401],
      [longLived, {}, 401],
    ] as const) {
      const { response, body } = await request(token, { headers });
      expect(response.status).toBe(status);
      expect(body.admission).toBeUndefined();
      expect(findKiloUserPepper).not.toHaveBeenCalled();
    }
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('refuses a token past its expiry even inside the verifier clock skew', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await mint({ iat: now - 240, exp: now - 30 });
    const { response, body } = await request(token);
    expect(response.status).toBe(401);
    expect(body.admission).toBeUndefined();
    expect(findKiloUserPepper).not.toHaveBeenCalled();
  });

  it('refuses a null live pepper before creating an admission', async () => {
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
    const { response, body } = await request(await mint());
    expect(response.status).toBe(401);
    expect(body.admission).toBeUndefined();
    expect(body.userId).toBeUndefined();
  });

  it('admits only the exact unbatched POST procedure while the flag is on', async () => {
    const token = await mint();
    for (const [path, method] of [
      ['/trpc/sendMessageV2', 'POST'],
      ['/trpc/createWorktreeChat?batch=1', 'POST'],
      ['/trpc/createWorktreeChat', 'GET'],
    ] as const) {
      const { response, body } = await request(token, { path, method });
      expect(response.status, `${method} ${path}`).toBe(401);
      expect(body.admission).toBeUndefined();
    }
    // A UTS credential is never retried through the legacy verifier once this deployment
    // accepts UTS; it is refused as an unadmitted route.
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('keeps the legacy path when the Worker flag is off', async () => {
    const token = await mint();
    const { response, body } = await request(token, {
      overrides: { UTS_WORKTREE_CHAT_ACCEPT: undefined },
    });
    expect(response.status).toBe(401);
    expect(body.admission).toBeUndefined();
    expect(findKiloUserPepper).not.toHaveBeenCalled();
    expect(validateKiloToken).not.toHaveBeenCalled();
  });
});
