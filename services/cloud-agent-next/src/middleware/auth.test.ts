import { Hono } from 'hono';
import type { Context } from 'hono';
import { trpcServer } from '@hono/trpc-server';
import { TRPC_ERROR_CODES_BY_KEY } from '@trpc/server/rpc';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { WORKTREE_CHAT_SCOPE } from '@kilocode/worker-utils/worktree-runtime-grant';
import {
  USER_AUTH_OBSERVATION_EVENT,
  resetUserAuthObservation,
} from '@kilocode/worker-utils/user-auth-observation';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  PERSONAL_RUNTIME_CONTROL_SCOPES,
} from '@kilocode/uts-contracts';
import { verifyKiloTokenForPolicy } from '@kilocode/worker-utils/kilo-token-policy';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import {
  createUtsFixture,
  FIXTURE_BLOCKED_SUBJECT,
  FIXTURE_REVOKED_SESSION,
  type FixtureClaims,
} from '@kilocode/worker-uts-auth/testing';
import type * as ValidateKiloTokenModule from '../validate-kilo-token.js';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
import type * as InternalServiceAuthModule from '../internal-service-auth.js';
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

const admitsInteractiveOrganizationCredential = vi.hoisted(() => vi.fn());
const readInteractiveOrganizationAccess = vi.hoisted(() => vi.fn());
vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredential,
  readInteractiveOrganizationAccess,
}));

const verifyServiceToken = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock('../internal-service-auth.js', async importOriginal => ({
  ...(await importOriginal<typeof InternalServiceAuthModule>()),
  verifyServiceToken,
}));

// The facade lists root sessions from Session Sync; this suite only checks the credential the
// routes exchange, so an empty page keeps the read deterministic.
vi.mock('../session-sync-root-sessions.js', () => ({
  listHostedRootSessions: async () => ({ items: [], nextCursor: null }),
}));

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

const { authMiddleware, clearScopedAdmissionCaches, sessionReaderResourceMetadata } =
  await import('./auth.js');
const { appRouter } = await import('../router.js');
const { createTrpcContext } = await import('../trpc-context.js');
const { currentInteractiveSessionSso, requireInteractiveSessionSso } =
  await import('../interactive-session-sso.js');

// One fixture for the whole file: the module-scope gates cache the verifier for an environment,
// and a second fixture would sign with keys that verifier never learned.
const utsFixture = createUtsFixture();
const { validateKiloToken } = await import('../validate-kilo-token.js');
const { logger } = await import('../logger.js');
const fixture = utsFixture;

beforeEach(() => {
  clearScopedAdmissionCaches();
  admitsInteractiveOrganizationCredential.mockReset().mockResolvedValue(true);
  readInteractiveOrganizationAccess.mockReset().mockResolvedValue('admitted');
});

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
    expect(logger.withFields).toHaveBeenCalledWith({ errorClass: 'Error' });
    expect(logger.error).toHaveBeenCalledWith('Authentication check unavailable');
    expect(JSON.stringify(vi.mocked(logger.withFields).mock.calls)).not.toContain(
      'pepper query failed'
    );
    expect(JSON.stringify(vi.mocked(logger.withFields).mock.calls)).not.toContain(
      'secret-token-value'
    );
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret-token-value');
  });

  it('returns a retryable 503 when reading NEXTAUTH_SECRET fails transiently', async () => {
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', authMiddleware);
    app.post('/trpc/:procedure', () => new Response('ok'));

    const response = await app.fetch(
      new Request('https://worker.test/trpc/send', { method: 'POST' }),
      {
        NEXTAUTH_SECRET: {
          get: async () => {
            throw new SecretUnavailableError('unavailable');
          },
        },
        HYPERDRIVE: { connectionString: 'postgres://test' },
      } as unknown as Env
    );
    const body: any = await response.json();

    expect(response.status).toBe(503);
    expect(body.error).toMatchObject({
      data: {
        code: 'SERVICE_UNAVAILABLE',
        httpStatus: 503,
        clientError: { code: 'SERVICE_UNAVAILABLE', retryable: true },
      },
    });
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it.each(['denied', 'missing', 'not_granted'] as const)(
    'keeps the non-retryable 401 when reading NEXTAUTH_SECRET fails with %s',
    async reason => {
      const app = new Hono<HonoContext>();
      app.use('/trpc/*', authMiddleware);
      app.post('/trpc/:procedure', () => new Response('ok'));

      const response = await app.fetch(
        new Request('https://worker.test/trpc/send', { method: 'POST' }),
        {
          NEXTAUTH_SECRET: {
            get: async () => {
              throw new SecretUnavailableError(reason);
            },
          },
          HYPERDRIVE: { connectionString: 'postgres://test' },
        } as unknown as Env
      );
      const body: any = await response.json();

      expect(response.status).toBe(401);
      expect(body.error).toMatchObject({
        message: 'Invalid token',
        data: {
          path: 'send',
          clientError: { code: 'UNAUTHORIZED', retryable: false },
        },
      });
      expect(validateKiloToken).toHaveBeenCalledWith(null, {
        secret: null,
        connectionString: 'postgres://test',
      });
    }
  );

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

  it('refuses a hosted CLI organization token whose sso_org does not match, admits a match and legacy', async () => {
    const organization = '11111111-1111-4111-8111-111111111111';
    const headers = { 'x-kilocode-organizationid': organization };
    readInteractiveOrganizationAccess.mockImplementation(
      async (_db: unknown, params: { ssoOrganizationId?: string }) =>
        params.ssoOrganizationId === undefined || params.ssoOrganizationId === 'org_target'
          ? 'admitted'
          : 'sso_required'
    );
    const mintOrganization = (ssoOrg?: string) =>
      mint({
        client_id: 'kilo-cli',
        org: organization,
        amr: ['sso'],
        ...(ssoOrg === undefined ? {} : { sso_org: ssoOrg }),
      });

    const mismatched = await request(await mintOrganization('org_other'), {
      path: '/trpc/listHostedWorkspaces',
      headers,
    });
    expect(mismatched.response.status).toBe(403);
    expect(mismatched.internalToken).toBeUndefined();
    expect(readInteractiveOrganizationAccess).toHaveBeenLastCalledWith(expect.anything(), {
      organizationId: organization,
      amr: ['sso'],
      tokenOrganizationId: organization,
      ssoOrganizationId: 'org_other',
      kiloUserId: 'current-app-user',
    });

    const matching = await request(await mintOrganization('org_target'), {
      path: '/trpc/listHostedWorkspaces',
      headers,
    });
    expect(matching.response.status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenLastCalledWith(expect.anything(), {
      organizationId: organization,
      amr: ['sso'],
      tokenOrganizationId: organization,
      ssoOrganizationId: 'org_target',
      kiloUserId: 'current-app-user',
    });

    const legacy = await request(await mintOrganization(), {
      path: '/trpc/listHostedWorkspaces',
      headers,
    });
    expect(legacy.response.status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenLastCalledWith(expect.anything(), {
      organizationId: organization,
      amr: ['sso'],
      tokenOrganizationId: organization,
      kiloUserId: 'current-app-user',
    });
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

  it('uses legacy admission for legacy-shaped bearers', async () => {
    vi.mocked(validateKiloToken).mockResolvedValue({
      success: true,
      userId: 'legacy',
      token: 'legacy',
    });
    const { calls } = await fixture;
    const before = { ...calls };
    const { response } = await request('legacy');
    expect(await response.json()).toEqual({ userId: 'legacy', hasToken: true });
    expect(calls).toEqual(before);
    expect(findKiloUserPepper).not.toHaveBeenCalled();
  });

  it('rejects a UTS-shaped bearer with a malformed org header before any legacy path', async () => {
    const token = await mint();
    const { response } = await request(token, {
      headers: { 'x-kilocode-organizationid': 'not-an-organization' },
    });
    expect(response.status).toBe(400);
    expect(validateKiloToken).not.toHaveBeenCalled();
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

  it('admits only an exact pending-interactions GET with its own personal scope', async () => {
    const path = '/trpc/getPendingInteractions';
    const token = await mint({ scope: 'cloud-agent-next:pending-interactions.read' });
    expect((await request(token, { path, method: 'POST' })).response.status).toBe(401);
    expect((await request(token, { path: `${path},getSession` })).response.status).toBe(401);
    vi.mocked(validateKiloToken).mockClear();
    expect((await request(await mint(), { path })).response.status).toBe(403);
    const orgToken = await mint({
      scope: 'cloud-agent-next:pending-interactions.read',
      org: '11111111-1111-4111-8111-111111111111',
    });
    expect((await request(orgToken, { path })).response.status).toBe(403);
    expect((await request(token)).response.status).toBe(403);
    const { response, secret } = await request(token, { path });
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
    const legacy = await request('legacy', { path });
    expect(await legacy.response.json()).toEqual({ userId: 'legacy', hasToken: true });
  });

  it('ignores an organization header on the personal pending-interactions read', async () => {
    const organization = '11111111-1111-4111-8111-111111111111';
    // A policy that would refuse every organization credential: the personal route must not ask.
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const token = await mint({ scope: 'cloud-agent-next:pending-interactions.read' });
    const { response } = await request(token, {
      path: '/trpc/getPendingInteractions',
      headers: { 'x-kilocode-organizationid': organization },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      scoped: claims.sub,
      userId: claims.sub,
      hasToken: false,
    });
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
  });

  it('admits only an exact message-result GET with its own personal scope', async () => {
    const path = '/trpc/getMessageResult';
    const token = await mint({ scope: 'cloud-agent-next:message-result.read' });
    expect((await request(token, { path, method: 'POST' })).response.status).toBe(401);
    expect((await request(token, { path: `${path},getSession` })).response.status).toBe(401);
    vi.mocked(validateKiloToken).mockClear();
    expect((await request(await mint(), { path })).response.status).toBe(403);
    const orgToken = await mint({
      scope: 'cloud-agent-next:message-result.read',
      org: '11111111-1111-4111-8111-111111111111',
    });
    expect((await request(orgToken, { path })).response.status).toBe(403);
    expect((await request(token)).response.status).toBe(403);
    const { response, secret } = await request(token, { path });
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
    const token = await mint({ scope: 'cloud-agent-next:message-result.read' });
    const headers = { 'x-kilocode-organizationid': '11111111-1111-4111-8111-111111111111' };
    expect((await request(token, { path, headers })).response.status).toBe(403);
  });

  it('admits a personal history page only under its own hydration scope', async () => {
    const path = '/trpc/getSessionMessagesPage';
    const token = await mint({ scope: 'cloud-agent-next:session-history.hydrate' });
    expect((await request(token, { path, method: 'POST' })).response.status).toBe(401);
    vi.mocked(validateKiloToken).mockClear();
    // Neither a passive read grant nor the message-result scope reaches hydration.
    expect((await request(await mint(), { path })).response.status).toBe(403);
    const resultToken = await mint({ scope: 'cloud-agent-next:message-result.read' });
    expect((await request(resultToken, { path })).response.status).toBe(403);
    const orgToken = await mint({
      scope: 'cloud-agent-next:session-history.hydrate',
      org: '11111111-1111-4111-8111-111111111111',
    });
    expect((await request(orgToken, { path })).response.status).toBe(403);
    const headers = { 'x-kilocode-organizationid': '11111111-1111-4111-8111-111111111111' };
    expect((await request(token, { path, headers })).response.status).toBe(403);
    const { response, secret } = await request(token, { path });
    expect(await response.json()).toEqual({
      scoped: claims.sub,
      userId: claims.sub,
      hasToken: false,
    });
    expect(secret.get).not.toHaveBeenCalled();
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('dispatches by the token tenant on the message-result route', async () => {
    const path = '/trpc/getMessageResult';
    const organization = '11111111-1111-4111-8111-111111111111';
    const personal = await mint({ scope: 'cloud-agent-next:message-result.read' });
    const personalAnswer = await request(personal, { path });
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
    expect((await request(wrongPersonal, { path })).response.status).toBe(403);
    const wrongOrg = await mint({ scope: 'cloud-agent-next:org-message-result.read' });
    expect((await request(wrongOrg, { path })).response.status).toBe(403);
    const orgToken = await mint({
      scope: 'cloud-agent-next:org-message-result.read',
      org: organization,
    });
    const orgAnswer = await request(orgToken, { path });
    expect(await orgAnswer.response.json()).toEqual({
      scoped: claims.sub,
      organization,
      userId: claims.sub,
      hasToken: false,
    });
  });

  it('dispatches organization history hydration by the token tenant', async () => {
    const path = '/trpc/getSessionMessagesPage';
    const organization = '11111111-1111-4111-8111-111111111111';
    const orgToken = await mint({
      scope: 'cloud-agent-next:org-session-history.hydrate',
      org: organization,
    });
    const allowed = await request(orgToken, { path });
    expect(await allowed.response.json()).toEqual({
      scoped: claims.sub,
      organization,
      userId: claims.sub,
      hasToken: false,
    });
    // A personal scope never reaches the organization route, nor the reverse.
    const wrongPersonal = await mint({
      scope: 'cloud-agent-next:session-history.hydrate',
      org: organization,
    });
    expect((await request(wrongPersonal, { path })).response.status).toBe(403);
    const wrongOrg = await mint({ scope: 'cloud-agent-next:org-session-history.hydrate' });
    expect((await request(wrongOrg, { path })).response.status).toBe(403);
    // A request organization different from the credential organization is refused.
    const headers = { 'x-kilocode-organizationid': '33333333-3333-4333-8333-333333333333' };
    expect((await request(orgToken, { path, headers })).response.status).toBe(403);
    expect((await request(orgToken, { path, method: 'POST' })).response.status).toBe(401);
    expect((await request(orgToken, { path: `${path},getSession?batch=1` })).response.status).toBe(
      401
    );
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('admits only an exact preview-options GET with its own personal scope', async () => {
    const path = '/trpc/getPreviewOptions';
    const token = await mint({ scope: 'cloud-agent-next:preview-options.read' });
    expect((await request(token, { path, method: 'POST' })).response.status).toBe(401);
    expect((await request(token, { path: `${path},getSession` })).response.status).toBe(401);
    vi.mocked(validateKiloToken).mockClear();
    expect((await request(await mint(), { path })).response.status).toBe(403);
    const orgToken = await mint({
      scope: 'cloud-agent-next:preview-options.read',
      org: '11111111-1111-4111-8111-111111111111',
    });
    expect((await request(orgToken, { path })).response.status).toBe(403);
    expect((await request(token)).response.status).toBe(403);
    const { response, secret } = await request(token, { path });
    expect(await response.json()).toEqual({
      scoped: claims.sub,
      userId: claims.sub,
      hasToken: false,
    });
    expect(secret.get).not.toHaveBeenCalled();
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('admits the preparation GET using the same live personal reader policy', async () => {
    const path = '/trpc/getPreparationAttempts';
    const token = await mint();
    const { response, secret } = await request(token, { path });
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
      const { response } = await request(await mint(claims), { path });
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
      expect((await request(token, options)).response.status).toBe(401);
    }
  });

  async function metadata(overrides: Partial<Env> = {}) {
    const app = new Hono<HonoContext>();
    app.get('/metadata', sessionReaderResourceMetadata);
    const response = await app.request('/metadata', {}, {
      ENVIRONMENT: 'development',
      UTS_FEED: (await fixture).feed,
      ...overrides,
    } as Env);
    return { response, body: (await response.json()) as { scopes_supported: string[] } };
  }

  it('advertises every dispatched scope', async () => {
    const { response, body } = await metadata();
    expect(response.status).toBe(200);
    expect(body.scopes_supported.sort()).toEqual(
      [
        'cloud-agent-next:sessions.read',
        'cloud-agent-next:pending-interactions.read',
        'cloud-agent-next:preview-options.read',
        'cloud-agent-next:org-message-result.read',
        'cloud-agent-next:environment-build.read',
        'cloud-agent-next:allocation-offers.read',
        'cloud-agent-next:message-result.read',
        'cloud-agent-next:session-history.hydrate',
        'cloud-agent-next:org-session-history.hydrate',
        WORKTREE_CHAT_SCOPE,
        'cloud-agent-next:sessions.interrupt',
        'cloud-agent-next:queue.cancel',
        'cloud-agent-next:questions.answer',
        'cloud-agent-next:questions.reject',
        'cloud-agent-next:permissions.answer',
        'cloud-agent-next:worktrees.delete-sole-session',
        'cloud-agent-next:sessions.delete',
        'cloud-agent-next:hosted-workspace-sessions.delete-personal',
      ].sort()
    );
  });

  it('advertises the exact dispatched scopes from the single cloud-agent gate', async () => {
    const { body } = await metadata();
    expect(body.scopes_supported).toEqual([
      'cloud-agent-next:sessions.read',
      'cloud-agent-next:sessions.delete',
      'cloud-agent-next:hosted-workspace-sessions.delete-personal',
      'cloud-agent-next:environment-build.read',
      ...Object.values(PERSONAL_RUNTIME_CONTROL_SCOPES),
      'cloud-agent-next:pending-interactions.read',
      'cloud-agent-next:preview-options.read',
      'cloud-agent-next:message-result.read',
      'cloud-agent-next:org-message-result.read',
      'cloud-agent-next:allocation-offers.read',
      'cloud-agent-next:session-history.hydrate',
      'cloud-agent-next:org-session-history.hydrate',
      'cloud-agent-next:worktrees.delete-sole-session',
      WORKTREE_CHAT_SCOPE,
    ]);
    expect(body.scopes_supported).not.toContain('cloud-agent-next:sessions.write');
    expect(body.scopes_supported).not.toContain('cloud-agent-next:sessions.terminal');
    expect(body.scopes_supported).not.toContain('cloud-agent-next:sessions.preview');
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

  it('refuses an interactive organization read the live SSO policy does not admit', async () => {
    const organization = '11111111-1111-4111-8111-111111111111';
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const token = await mint({ org: organization });
    const { response } = await request(token, {
      headers: { 'x-kilocode-organizationid': organization },
    });
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({
      error: { message: 'Session access denied' },
    });
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: organization,
      amr: undefined,
      tokenOrganizationId: organization,
    });
  });

  it('admits an interactive organization read that signed in through SSO', async () => {
    const organization = '11111111-1111-4111-8111-111111111111';
    const token = await mint({ org: organization, amr: ['sso'] });
    const { response } = await request(token, {
      headers: { 'x-kilocode-organizationid': organization },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      scoped: claims.sub,
      organization,
      hasToken: false,
    });
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: organization,
      amr: ['sso'],
      tokenOrganizationId: organization,
    });
  });

  it('returns an uncached retryable 503 when the live SSO policy read fails', async () => {
    const organization = '11111111-1111-4111-8111-111111111111';
    admitsInteractiveOrganizationCredential.mockRejectedValue(new Error('policy read failed'));
    const { response } = await request(await mint({ org: organization }), {
      headers: { 'x-kilocode-organizationid': organization },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('applies the live SSO policy to a mobile organization pending-interactions read', async () => {
    const organization = '11111111-1111-4111-8111-111111111111';
    const path = '/trpc/getPendingInteractions';
    const token = await mint({
      aud: 'kilo-api',
      scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
      client_id: 'kilo-mobile',
      org: organization,
    });
    const headers = { 'x-kilocode-organizationid': organization };

    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const refused = await request(token, { path, headers });
    expect(refused.response.status).toBe(403);
    expect(refused.response.headers.get('cache-control')).toBe('no-store');
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: organization,
      amr: undefined,
      tokenOrganizationId: organization,
    });

    admitsInteractiveOrganizationCredential.mockRejectedValue(new Error('policy read failed'));
    const unavailable = await request(token, { path, headers });
    expect(unavailable.response.status).toBe(503);
    expect(unavailable.response.headers.get('cache-control')).toBe('no-store');

    admitsInteractiveOrganizationCredential.mockResolvedValue(true);
    expect((await request(token, { path, headers })).response.status).toBe(200);
  });

  it('admits a mobile organization pending-interactions read that signed in through SSO', async () => {
    const organization = '11111111-1111-4111-8111-111111111111';
    const token = await mint({
      aud: 'kilo-api',
      scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
      client_id: 'kilo-mobile',
      org: organization,
      amr: ['sso'],
    });
    const { response } = await request(token, {
      path: '/trpc/getPendingInteractions',
      headers: { 'x-kilocode-organizationid': organization },
    });
    expect(response.status).toBe(200);
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: organization,
      amr: ['sso'],
      tokenOrganizationId: organization,
    });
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
    const { response, secret } = await request(token, { path: '/trpc/getEgressAudit' });
    expect(response.status).toBe(401);
    expect(secret.get).not.toHaveBeenCalled();
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('admits a legacy bearer', async () => {
    vi.mocked(validateKiloToken).mockResolvedValue({
      success: true,
      userId: 'legacy',
      token: 'legacy',
    });
    const { response } = await request('legacy');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ userId: 'legacy', hasToken: true });
  });

  it('does not offer UTS admission to other procedures, non-GET requests, or mixed batches', async () => {
    const token = await mint();
    // The message-result route is offered now, so a read token is refused for its scope.
    expect((await request(token, { path: '/trpc/getMessageResult' })).response.status).toBe(403);
    for (const options of [{ path: '/trpc/getSession,start?batch=1' }, { method: 'POST' }]) {
      expect((await request(token, options)).response.status).toBe(401);
    }
    // Bot procedures verify their own grant before any read path can admit the bearer.
    for (const path of ['/trpc/prepareSession', '/trpc/initiateFromKilocodeSessionV2']) {
      expect((await request(token, { path, method: 'POST' })).response.status).toBe(403);
    }
    expect(findKiloUserPepper).not.toHaveBeenCalled();
  });

  it('accepts a live sole-worktree delete scope only on its exact single POST', async () => {
    const scope = 'cloud-agent-next:worktrees.delete-sole-session';
    const path = '/trpc/deleteWorktree';
    const options = { path, method: 'POST' };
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
      { ...options, method: 'GET' },
      { ...options, path: `${path}?batch=1` },
      { ...options, path: `${path},deleteSession?batch=1` },
    ]) {
      expect((await request(token, outside)).response.status).toBe(401);
    }
    // Both personal delete routes are offered now, so the wrong scope is refused there.
    for (const other of ['/trpc/deleteHostedWorkspaceSession', '/trpc/deleteSession']) {
      expect((await request(token, { path: other, method: 'POST' })).response.status).toBe(403);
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
      'sessionDeleteUserId',
      'deleteHostedWorkspaceSession',
    ],
    [
      'deleteHostedWorkspaceSession',
      'cloud-agent-next:hosted-workspace-sessions.delete-personal',
      'hostedDeleteUserId',
      'deleteSession',
    ],
  ] as const)(
    'admits only the personal %s POST for the personal browser',
    async (route, scope, identity, otherRoute) => {
      const path = `/trpc/${route}`;
      const options = { path, method: 'POST' };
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
        { ...options, method: 'GET' },
        { ...options, path: `${path}/` },
        { ...options, path: `${path}?batch=1` },
        { ...options, path: `${path},${otherRoute}?batch=1` },
      ]) {
        expect((await request(token, refused)).response.status).toBe(401);
      }
      // The sibling personal delete is offered now; this credential has another scope.
      expect(
        (await request(token, { path: `/trpc/${otherRoute}`, method: 'POST' })).response.status
      ).toBe(403);

      vi.mocked(validateKiloToken).mockResolvedValue({
        success: true,
        userId: 'legacy',
        token: 'legacy',
      });
      const legacy = await request('legacy', options);
      expect(await legacy.response.json()).toEqual({ userId: 'legacy', hasToken: true });
    }
  );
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
      headers = {},
    }: {
      path?: string;
      method?: string;
      overrides?: Partial<Env>;
      headers?: Record<string, string>;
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
    return { response, secret, read };
  }

  it('uses legacy admission for legacy-shaped bearers', async () => {
    vi.mocked(validateKiloToken).mockResolvedValue({
      success: true,
      userId: 'legacy',
      token: 'legacy',
    });
    const { calls } = await fixture;
    const before = { ...calls };
    const { response } = await request('legacy');
    expect(await response.json()).toEqual({ userId: 'legacy', hasToken: true });
    expect(calls).toEqual(before);
    expect(findKiloUserPepper).not.toHaveBeenCalled();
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

  it('ignores an organization header on a personal build read without consulting SSO', async () => {
    const organization = '11111111-1111-4111-8111-111111111111';
    // A policy that would refuse every organization credential: the personal route must not ask.
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const { response, read } = await request(await mint(), {
      headers: { 'x-kilocode-organizationid': organization },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ scoped: claims.sub, hasToken: false });
    expect(read).toHaveBeenCalledTimes(1);
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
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

  it('admits the personal history hydrator only under its own signed scope', async () => {
    const hydrate = await mint({
      scope: 'kilo-api:cloud-agent.session-history.hydrate',
      client_id: 'kilo-mobile',
    });
    expect((await request(hydrate, { path: '/trpc/getSessionMessagesPage' })).status).toBe(200);
    // The passive read scope never selects the effectful hydrator.
    expect((await request(await mint(), { path: '/trpc/getSessionMessagesPage' })).status).toBe(
      403
    );
  });

  it('refuses an organization-bearing hydrate token', async () => {
    const hydrate = await mint({
      scope: 'kilo-api:cloud-agent.session-history.hydrate',
      client_id: 'kilo-mobile',
      org: '22222222-2222-4222-8222-222222222222',
    });
    expect((await request(hydrate, { path: '/trpc/getSessionMessagesPage' })).status).toBe(403);
  });

  it('admits organization history hydration only under its own org-bound scope', async () => {
    const path = '/trpc/getSessionMessagesPage';
    const organization = '22222222-2222-4222-8222-222222222222';
    const orgHydrate = await mint({
      scope: 'kilo-api:cloud-agent.org-session-history.hydrate',
      client_id: 'kilo-extension',
      org: organization,
    });
    const allowed = await request(orgHydrate, { path });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({
      scoped: readClaims.sub,
      userId: readClaims.sub,
      organization,
      hasToken: false,
    });
    // The passive read scope never selects organization hydration.
    expect((await request(await mint({ org: organization }), { path })).status).toBe(403);
    // A personal credential on the organization route is refused.
    const personalOrgScope = await mint({
      scope: 'kilo-api:cloud-agent.org-session-history.hydrate',
      client_id: 'kilo-extension',
    });
    expect((await request(personalOrgScope, { path })).status).toBe(403);
    // A request organization different from the credential organization is refused.
    const wrongHeader = { 'x-kilocode-organizationid': '33333333-3333-4333-8333-333333333333' };
    expect((await request(orgHydrate, { path, headers: wrongHeader })).status).toBe(403);
    const matchingHeader = { 'x-kilocode-organizationid': organization.toUpperCase() };
    expect((await request(orgHydrate, { path, headers: matchingHeader })).status).toBe(200);
  });

  async function request(
    token: string,
    {
      path = '/trpc/getSession',
      method = 'GET',
      headers = {},
    }: {
      path?: string;
      method?: string;
      headers?: Record<string, string>;
    } = {}
  ) {
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', authMiddleware);
    app.all('/trpc/*', c =>
      c.json({
        scoped: c.get('utsSessionReaderUserId'),
        userId: c.get('userId'),
        organization: c.get('utsSessionReaderOrganizationId'),
        sessionDeleteUserId: c.get('utsSessionDeleteUserId'),
        hostedDeleteUserId: c.get('utsHostedWorkspaceDeleteUserId'),
        worktreeDeleteUserId: c.get('utsSoleWorktreeDeleteUserId'),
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

  it('admits only a write grant on each write procedure', async () => {
    const write = await mint(writeClaims);
    const read = await mint();
    for (const path of [
      'initiateFromKilocodeSessionV2',
      'sendMessageV2',
      'answerQuestion',
      'answerPermission',
      'interruptSession',
      'rejectQuestion',
      'createTerminal',
      'resizeTerminal',
      'closeTerminal',
    ]) {
      const options = { path: `/trpc/${path}`, method: 'POST' };
      const admitted = await request(write, options);
      expect(admitted.status, path).toBe(200);
      await expect(admitted.json()).resolves.toMatchObject({ scoped: readClaims.sub });
      expect((await request(read, options)).status, path).toBe(403);
    }
  });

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
    expect((await request(write, { path: '/trpc/getEgressAudit' })).status).toBe(401);
  });

  it.each(['kilo-mobile', 'kilo-extension'])(
    'admits only a personal %s write grant on exact delete POSTs',
    async clientId => {
      const claims = { ...writeClaims, client_id: clientId };
      const write = await mint(claims);
      const read = await mint({ client_id: clientId });
      const organization = await mint({ ...claims, org: '22222222-2222-4222-8222-222222222222' });
      for (const [route, identity] of [
        ['deleteSession', 'sessionDeleteUserId'],
        ['deleteHostedWorkspaceSession', 'hostedDeleteUserId'],
        ['deleteWorktree', 'worktreeDeleteUserId'],
      ] as const) {
        const path = `/trpc/${route}`;
        const options = { path, method: 'POST' };
        const admitted = await request(write, options);
        expect(admitted.status, route).toBe(200);
        // The personal handler runs on the delete identity alone, never a general user identity.
        await expect(admitted.json()).resolves.toEqual({
          [identity]: claims.sub,
          hasToken: false,
        });
        expect((await request(read, options)).status, route).toBe(403);
        expect((await request(organization, options)).status, route).toBe(403);
        for (const outside of [
          { path, method: 'GET' },
          { path: `${path}?batch=1`, method: 'POST' },
          { path: `${path},deleteHostedWorkspaceSession?batch=1`, method: 'POST' },
        ]) {
          expect((await request(write, outside)).status, route).toBe(401);
        }
      }
      expect(validateKiloToken).not.toHaveBeenCalled();
    }
  );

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
    expect((await request(kiloApiOnUndispatched, { path: '/trpc/getEgressAudit' })).status).toBe(
      401
    );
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

  it('answers the live SSO policy for the organization a personal grant selects', async () => {
    const organization = '22222222-2222-4222-8222-222222222222';
    const token = await mint();
    const headers = { 'x-kilocode-organizationid': organization };

    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const refused = await request(token, { headers });
    expect(refused.status).toBe(403);
    expect(refused.headers.get('cache-control')).toBe('no-store');
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: organization,
      amr: undefined,
    });

    admitsInteractiveOrganizationCredential.mockRejectedValue(new Error('policy read failed'));
    const unavailable = await request(token, { headers });
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('cache-control')).toBe('no-store');
  });

  it('refuses a blocked account after the gate', async () => {
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: true });
    expect((await request(await mint())).status).toBe(401);
  });
});

describe('UTS kilo-api environment build status admission', () => {
  const fixture = utsFixture;
  const claims = {
    aud: 'kilo-api',
    scope: 'kilo-api:cloud-agent.sessions.read',
    sub: 'mobile-user',
    client_id: 'kilo-mobile',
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
      headers = {},
    }: {
      path?: string;
      method?: string;
      headers?: Record<string, string>;
    } = {}
  ) {
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', authMiddleware);
    app.all('/trpc/*', c =>
      c.json({
        environmentBuildRead: c.get('utsEnvironmentBuildReadUserId') ?? null,
        sessionReader: c.get('utsSessionReaderUserId') ?? null,
        userId: c.get('userId') ?? null,
        organization: c.get('utsSessionReaderOrganizationId') ?? null,
        hasToken: c.get('authToken') !== undefined,
      })
    );
    const pending: Promise<unknown>[] = [];
    const response = await app.request(
      path,
      { method, headers: { authorization: `Bearer ${token}`, ...headers } },
      {
        NEXTAUTH_SECRET: { get: async () => 'synthetic-legacy-secret' },
        HYPERDRIVE: { connectionString: 'fixture' },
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

  it('admits forwarded sessions.read without the browser build-read identity', async () => {
    const response = await request(await mint());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      environmentBuildRead: null,
      sessionReader: claims.sub,
      userId: claims.sub,
      organization: null,
      hasToken: false,
    });
  });

  it('answers the live SSO policy for the selected organization', async () => {
    const organization = '22222222-2222-4222-8222-222222222222';
    const headers = { 'x-kilocode-organizationid': organization };

    const admitted = await request(await mint(), { headers });
    expect(admitted.status).toBe(200);
    expect(await admitted.json()).toEqual({
      environmentBuildRead: null,
      sessionReader: claims.sub,
      userId: claims.sub,
      organization,
      hasToken: false,
    });
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: organization,
      amr: undefined,
    });

    clearScopedAdmissionCaches();
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const refused = await request(await mint(), { headers });
    expect(refused.status).toBe(403);
    expect(refused.headers.get('cache-control')).toBe('no-store');
  });

  it.each<[string, Partial<FixtureClaims>, number]>([
    ['wrong build-read scope', { scope: 'cloud-agent-next:environment-build.read' }, 403],
    ['wrong write scope', { scope: 'kilo-api:cloud-agent.sessions.write' }, 403],
    ['organization claim', { org: '11111111-1111-4111-8111-111111111111' }, 403],
    ['disallowed client', { client_id: 'kilo-web' }, 403],
    ['delegated actor', { act: { sub: 'workload' } }, 403],
  ])(
    'refuses a kilo-api build status token with %s before account lookup',
    async (_name, overrides, status) => {
      const response = await request(await mint(overrides));
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(findKiloUserPepper).not.toHaveBeenCalled();
    }
  );

  it('keeps cloud-agent-next sessions.read refused on build status', async () => {
    const token = await mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      client_id: 'kilo-web',
    });
    expect((await request(token)).status).toBe(403);
    expect(findKiloUserPepper).not.toHaveBeenCalled();
  });

  it('keeps logs, mutations, POST and batched requests refused', async () => {
    const token = await mint();
    expect((await request(token, { path: '/trpc/getEnvironmentBuildLogs' })).status).toBe(403);
    expect((await request(token, { path: '/trpc/buildEnvironment', method: 'POST' })).status).toBe(
      401
    );
    expect((await request(token, { method: 'POST' })).status).toBe(401);
    for (const path of [
      '/trpc/getEnvironmentBuildStatus?batch=1',
      '/trpc/getEnvironmentBuildStatus,getEnvironmentBuildLogs?batch=1',
    ]) {
      expect((await request(token, { path })).status).toBe(401);
    }
    expect(findKiloUserPepper).not.toHaveBeenCalled();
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
    const start = Date.now();
    const { fixture, cancelled, reader } = await openStream(sid, [
      'data: connected\n\n',
      'data: after-revocation\n\n',
    ]);
    try {
      expect(await reader.read()).toMatchObject({ done: false });
      await fixture.setRevokedSessions([sid]);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(start + 31_000);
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
      // Well inside the token lifetime: a reachable feed refreshes and the stream continues.
      vi.useFakeTimers({ toFake: ['Date'] });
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
      ENVIRONMENT: 'development',
      UTS_FEED: (await fixture).feed,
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
        SESSION_INGEST: {
          createSessionForCloudAgent,
        } as unknown as Env['SESSION_INGEST'],
      })
    );
    expect(res.status).toBe(401);
    expect(createSessionForCloudAgent).not.toHaveBeenCalled();
  });
});

describe('header-selected listPreviewServices SSO deferral', () => {
  const fixture = utsFixture;
  const ssoOrg = '11111111-1111-4111-8111-111111111111';
  const openOrg = '22222222-2222-4222-8222-222222222222';
  const worktreeId = 'worktree_22345678-1234-4234-8234-123456789abc';
  const memberId = 'current-app-user';

  beforeEach(() => {
    vi.mocked(validateKiloToken).mockResolvedValue({ success: false, error: 'Invalid token' });
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
    admitsInteractiveOrganizationCredential.mockImplementation(
      async (_db: unknown, params: { organizationId: string }) => params.organizationId !== ssoOrg
    );
  });

  function workspaceFor(organizationId: string, userId: string) {
    return {
      workspaceId: worktreeId,
      userId,
      organizationId,
      name: null,
      repositoryProvider: 'github',
      gitUrl: 'https://github.com/Kilo-Org/cloud',
      gitBranch: 'main',
      profileId: null,
      deletionState: 'active',
      created: 1,
      updated: 1,
      lastActivity: 1,
      sessions: [],
      nextSessionCursor: null,
    };
  }

  async function mintPersonal() {
    return (await fixture).mint({
      aud: 'kilo-api',
      scope: 'kilo-api:cloud-agent.sessions.read',
      sub: memberId,
      client_id: 'kilo-extension',
    });
  }

  async function requestList(token: string, organizationId: string, workspaceUserId: string) {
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
    const url = new URL('https://worker.test/trpc/listPreviewServices');
    url.searchParams.set('input', JSON.stringify({ worktreeId, organizationId }));
    return server.fetch(
      new Request(url, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          'x-kilocode-organizationid': organizationId,
        },
      }),
      {
        ENVIRONMENT: 'development',
        UTS_FEED: (await fixture).feed,
        HYPERDRIVE: { connectionString: 'postgres://fixture' },
        SESSION_INGEST: {
          getCloudAgentWorkspace: async () => workspaceFor(organizationId, workspaceUserId),
        } as unknown as Env['SESSION_INGEST'],
      } as unknown as Env
    );
  }

  it('gives an outsider the same workspace-denied 403 for an SSO-required and an open organization', async () => {
    const token = await mintPersonal();
    const messages: string[] = [];
    for (const organizationId of [ssoOrg, openOrg]) {
      const res = await requestList(token, organizationId, 'user_other');
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: { message: string } };
      messages.push(body.error.message);
    }
    expect(messages).toEqual(['Workspace access denied', 'Workspace access denied']);
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
  });

  it('tells an authorized member lacking SSO that the organization requires SSO sign-in', async () => {
    const res = await requestList(await mintPersonal(), ssoOrg, memberId);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe('This organization requires SSO sign-in');
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: ssoOrg })
    );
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
    }: {
      path?: string;
      method?: string;
      headers?: Record<string, string>;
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
      ENVIRONMENT: 'development',
      UTS_FEED: (await fixture).feed,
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

  it('admits only the exact unbatched POST procedure', async () => {
    const token = await mint();
    for (const [path, method, status] of [
      // A bot procedure verifies the bearer as a work grant before any read route.
      ['/trpc/sendMessageV2', 'POST', 403],
      ['/trpc/createWorktreeChat?batch=1', 'POST', 401],
      ['/trpc/createWorktreeChat', 'GET', 401],
    ] as const) {
      const { response, body } = await request(token, { path, method });
      expect(response.status, `${method} ${path}`).toBe(status);
      expect(body.admission).toBeUndefined();
    }
    // A UTS credential is never retried through the legacy verifier once this deployment
    // accepts UTS; it is refused as an unadmitted route.
    expect(validateKiloToken).not.toHaveBeenCalled();
  });

  it('refuses an organization launch the live SSO policy does not admit', async () => {
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const { response, body } = await request(await mint({ org: organization }), {
      headers: { 'x-kilocode-organizationid': organization },
    });
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(body.admission).toBeUndefined();
  });

  it('admits an organization launch that signed in through SSO', async () => {
    const { response } = await request(await mint({ org: organization, amr: ['sso'] }), {
      headers: { 'x-kilocode-organizationid': organization },
    });
    expect(response.status).toBe(200);
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: organization,
      amr: ['sso'],
      tokenOrganizationId: organization,
    });
  });

  it('returns an uncached retryable 503 when the live SSO read fails', async () => {
    admitsInteractiveOrganizationCredential.mockRejectedValue(new Error('policy read failed'));
    const { response, body } = await request(await mint({ org: organization }), {
      headers: { 'x-kilocode-organizationid': organization },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(body.admission).toBeUndefined();
  });
});

describe('interactive session SSO context', () => {
  const fixture = utsFixture;
  const organization = '11111111-1111-4111-8111-111111111111';
  const mint = async (overrides: Partial<FixtureClaims> = {}) =>
    (await fixture).mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      sub: 'current-app-user',
      client_id: 'kilo-web',
      ...overrides,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    admitsInteractiveOrganizationCredential.mockReset().mockResolvedValue(true);
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
  });

  /** The SSO facts the request's admission left for the handler that resolves a session. */
  async function readContext(token: string, headers: Record<string, string> = {}) {
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', authMiddleware);
    app.all('/trpc/getSession', c => c.json({ sso: currentInteractiveSessionSso() ?? null }));
    const response = await app.request(
      '/trpc/getSession',
      { method: 'GET', headers: { authorization: `Bearer ${token}`, ...headers } },
      {
        NEXTAUTH_SECRET: { get: async () => 'synthetic-legacy-secret' },
        HYPERDRIVE: { connectionString: 'postgres://fixture' },
        ENVIRONMENT: 'development',
        UTS_FEED: (await fixture).feed,
      } as Env,
      { waitUntil: () => {}, props: {}, passThroughOnException: () => {} }
    );
    return { status: response.status, body: (await response.json()) as { sso: unknown } };
  }

  it('carries a personal token SSO method and provenance to the handler', async () => {
    const token = await mint({ amr: ['sso'], sso_org: 'org_target' });

    const { status, body } = await readContext(token);

    expect(status).toBe(200);
    expect(body.sso).toEqual({ amr: ['sso'], ssoOrganizationId: 'org_target' });
  });

  it('refuses an organization-bound token whose SSO session signed elsewhere', async () => {
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const token = await mint({ org: organization, amr: ['sso'], sso_org: 'org_other' });

    const { status } = await readContext(token, { 'x-kilocode-organizationid': organization });

    expect(status).toBe(403);
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: organization,
      amr: ['sso'],
      tokenOrganizationId: organization,
      ssoOrganizationId: 'org_other',
    });
  });

  it('carries the organization the admission already proved', async () => {
    const token = await mint({ org: organization, amr: ['sso'], sso_org: 'org_target' });

    const { status, body } = await readContext(token, {
      'x-kilocode-organizationid': organization,
    });

    expect(status).toBe(200);
    expect(body.sso).toEqual({
      amr: ['sso'],
      tokenOrganizationId: organization,
      ssoOrganizationId: 'org_target',
      admittedOrganizationId: organization,
    });
  });
});

describe('legacy Kilo token organization SSO enforcement', () => {
  const organization = '11111111-1111-4111-8111-111111111111';
  type LegacySuccess = Extract<Awaited<ReturnType<typeof validateKiloToken>>, { success: true }>;

  beforeEach(() => {
    vi.clearAllMocks();
    admitsInteractiveOrganizationCredential.mockReset().mockResolvedValue(true);
  });

  async function requestLegacy(
    result: LegacySuccess,
    options: {
      path?: string;
      method?: string;
      onCall?: (c: Context<HonoContext>) => void | Promise<void>;
    } = {}
  ) {
    vi.mocked(validateKiloToken).mockResolvedValue(result);
    const app = new Hono<HonoContext>();
    let handlerCalled = false;
    let observedSso = undefined as ReturnType<typeof currentInteractiveSessionSso>;
    app.use('/trpc/*', authMiddleware);
    app.all('/trpc/*', async c => {
      handlerCalled = true;
      observedSso = currentInteractiveSessionSso();
      await options.onCall?.(c);
      return c.json({ ok: true });
    });
    const response = await app.request(
      options.path ?? '/trpc/getSession',
      {
        method: options.method ?? 'GET',
        headers: { authorization: 'Bearer legacy-token' },
      },
      {
        NEXTAUTH_SECRET: { get: async () => 'synthetic-legacy-secret' },
        HYPERDRIVE: { connectionString: 'postgres://fixture' },
        ENVIRONMENT: 'development',
      } as Env,
      { waitUntil: () => {}, props: {}, passThroughOnException: () => {} }
    );
    return { response, handlerCalled, observedSso };
  }

  it('refuses an org-bound legacy token the live SSO policy denies', async () => {
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const { response, handlerCalled } = await requestLegacy({
      success: true,
      userId: 'legacy',
      token: 'legacy',
      organizationId: organization,
    });

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(handlerCalled).toBe(false);
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: organization,
      amr: undefined,
      tokenOrganizationId: organization,
    });
  });

  it('fails closed with 503 when the legacy SSO policy read fails', async () => {
    admitsInteractiveOrganizationCredential.mockRejectedValue(new Error('policy read failed'));
    const { response, handlerCalled } = await requestLegacy({
      success: true,
      userId: 'legacy',
      token: 'legacy',
      organizationId: organization,
    });

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(handlerCalled).toBe(false);
  });

  it('carries an admitted org-bound legacy token into the interactive SSO context', async () => {
    const { response, observedSso } = await requestLegacy(
      {
        success: true,
        userId: 'legacy',
        token: 'legacy',
        organizationId: organization,
      },
      {
        onCall: async c => {
          await requireInteractiveSessionSso(c.env, organization);
        },
      }
    );

    expect(response.status).toBe(200);
    expect(observedSso).toBeDefined();
    expect(observedSso?.amr).toBeUndefined();
    expect(observedSso).toMatchObject({
      tokenOrganizationId: organization,
      admittedOrganizationId: organization,
    });
    // The middleware admission is reused for the same organization downstream.
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledTimes(1);
  });

  it('carries a personal legacy token into the interactive SSO context', async () => {
    const { response, observedSso } = await requestLegacy({
      success: true,
      userId: 'legacy',
      token: 'legacy',
    });

    expect(response.status).toBe(200);
    expect(observedSso).toBeDefined();
    expect(observedSso?.amr).toBeUndefined();
    expect(observedSso).not.toHaveProperty('tokenOrganizationId');
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
  });

  it('refuses an unbound personal legacy token whose resolved organization requires SSO', async () => {
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    let refusal: unknown;
    const { response } = await requestLegacy(
      { success: true, userId: 'legacy', token: 'legacy' },
      {
        onCall: async c => {
          await requireInteractiveSessionSso(c.env, organization).catch(error => {
            refusal = error;
          });
        },
      }
    );

    expect(response.status).toBe(200);
    expect(refusal).toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: organization,
      amr: undefined,
    });
  });

  it('fails closed when an unbound personal legacy token reaches an unavailable SSO policy', async () => {
    admitsInteractiveOrganizationCredential.mockRejectedValue(new Error('policy read failed'));
    let refusal: unknown;
    const { response } = await requestLegacy(
      { success: true, userId: 'legacy', token: 'legacy' },
      {
        onCall: async c => {
          await requireInteractiveSessionSso(c.env, organization).catch(error => {
            refusal = error;
          });
        },
      }
    );

    expect(response.status).toBe(200);
    expect(refusal).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('keeps bot legacy credentials exempt from interactive SSO policy checks', async () => {
    const { response, observedSso } = await requestLegacy({
      success: true,
      userId: 'bot',
      token: 'bot-token',
      botId: 'bot-1',
      organizationId: organization,
    });

    expect(response.status).toBe(200);
    expect(observedSso).toBeUndefined();
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
  });

  type CredentialMarkers = Pick<
    LegacySuccess,
    'tokenPurpose' | 'internalApiUse' | 'tokenSource' | 'runtimeAdmissionSource'
  >;
  it.each<[string, CredentialMarkers]>([
    [
      'an internal-service automation token',
      {
        tokenPurpose: 'internal-service',
        runtimeAdmissionSource: 'automation',
        internalApiUse: true,
      },
    ],
    ['an internal-service token without bot identity', { tokenPurpose: 'internal-service' }],
    [
      'an internal-service token marked as a user runtime admission',
      { tokenPurpose: 'internal-service', runtimeAdmissionSource: 'user' },
    ],
    ['a delegated-workload token', { tokenPurpose: 'delegated-workload' }],
    [
      'a delegated-workload token marked as a user runtime admission',
      { tokenPurpose: 'delegated-workload', runtimeAdmissionSource: 'user' },
    ],
    ['an internal API token', { internalApiUse: true }],
    ['an automation runtime admission token', { runtimeAdmissionSource: 'automation' }],
    ['a legacy service token source', { tokenSource: 'cloud-agent' }],
    ['an automation workflow token source', { tokenSource: 'webhook-trigger' }],
  ])('keeps %s exempt from interactive SSO policy checks', async (_name, credential) => {
    const { response, observedSso } = await requestLegacy({
      success: true,
      userId: 'service',
      token: 'service-token',
      organizationId: organization,
      ...credential,
    });

    expect(response.status).toBe(200);
    expect(observedSso).toBeUndefined();
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
  });

  it.each<[string, CredentialMarkers]>([
    [
      'a legacy credential marked as a user runtime admission',
      { tokenSource: 'cloud-agent', runtimeAdmissionSource: 'user' },
    ],
    ['a legacy credential with an unrecognized service token source', { tokenSource: 'unknown' }],
  ])('enforces SSO for %s', async (_name, credential) => {
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const { response } = await requestLegacy({
      success: true,
      userId: 'user-1',
      token: 'user-token',
      organizationId: organization,
      ...credential,
    });

    expect(response.status).toBe(403);
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: organization,
      amr: undefined,
      tokenOrganizationId: organization,
    });
  });

  it('enforces SSO for a human-api credential with a service token source', async () => {
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const { response } = await requestLegacy({
      success: true,
      userId: 'user-1',
      token: 'human-token',
      organizationId: organization,
      tokenPurpose: 'human-api',
      tokenSource: 'cloud-agent',
    });

    expect(response.status).toBe(403);
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: organization,
      amr: undefined,
      tokenOrganizationId: organization,
    });
  });

  it('passes verified browser SSO provenance on a human-api control token into middleware and downstream SSO checks', async () => {
    const workosOrgId = 'org_workos_synthetic_1';
    const { response, handlerCalled, observedSso } = await requestLegacy(
      {
        success: true,
        userId: 'user-1',
        token: 'browser-control-token',
        organizationId: organization,
        tokenPurpose: 'human-api',
        tokenSource: 'cloud-agent',
        runtimeAdmissionSource: 'user',
        ssoOrganizationId: workosOrgId,
      },
      {
        path: '/trpc/prepareSession',
        method: 'POST',
        onCall: async c => {
          await requireInteractiveSessionSso(c.env, organization);
        },
      }
    );

    expect(response.status).toBe(200);
    expect(handlerCalled).toBe(true);
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledTimes(1);
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: organization,
      amr: ['sso'],
      ssoOrganizationId: workosOrgId,
      tokenOrganizationId: organization,
    });
    expect(observedSso).toEqual({
      amr: ['sso'],
      ssoOrganizationId: workosOrgId,
      tokenOrganizationId: organization,
      admittedOrganizationId: organization,
    });
  });

  it('refuses a human-api control token whose verified SSO provenance the live org policy rejects', async () => {
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const workosOrgId = 'org_workos_foreign';
    const { response, handlerCalled } = await requestLegacy(
      {
        success: true,
        userId: 'user-1',
        token: 'browser-control-token',
        organizationId: organization,
        tokenPurpose: 'human-api',
        tokenSource: 'cloud-agent',
        runtimeAdmissionSource: 'user',
        ssoOrganizationId: workosOrgId,
      },
      { path: '/trpc/prepareSession', method: 'POST' }
    );

    expect(response.status).toBe(403);
    expect(handlerCalled).toBe(false);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: organization,
      amr: ['sso'],
      ssoOrganizationId: workosOrgId,
      tokenOrganizationId: organization,
    });
  });

  it('propagates verified SSO provenance from an unbound human-api control token into downstream requireInteractiveSessionSso', async () => {
    const workosOrgId = 'org_workos_synthetic_1';
    const { response, observedSso } = await requestLegacy(
      {
        success: true,
        userId: 'user-1',
        token: 'personal-browser-control-token',
        tokenPurpose: 'human-api',
        tokenSource: 'cloud-agent',
        runtimeAdmissionSource: 'user',
        ssoOrganizationId: workosOrgId,
      },
      {
        onCall: async c => {
          await requireInteractiveSessionSso(c.env, organization);
        },
      }
    );

    expect(response.status).toBe(200);
    expect(observedSso).toEqual({
      amr: ['sso'],
      ssoOrganizationId: workosOrgId,
    });
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: organization,
      amr: ['sso'],
      ssoOrganizationId: workosOrgId,
    });
  });

  it('keeps Cloud Agent authority credentials exempt from SSO policy checks', async () => {
    const cloudAgentAuthority = {
      version: 1 as const,
      ownerId: 'user-1',
      parentSessionId: 'workspace_12345678-1234-4234-8234-123456789abc',
      organizationId: organization,
      authorizationId: '12345678-1234-4234-8234-123456789abc',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
    };
    const { response, observedSso } = await requestLegacy(
      {
        success: true,
        userId: 'user-1',
        token: 'authority-token',
        organizationId: organization,
        cloudAgentAuthority,
      },
      { path: '/trpc/prepareSession', method: 'POST' }
    );

    expect(response.status).toBe(200);
    expect(observedSso).toBeUndefined();
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
  });
});

describe('UTS concurrent auth lookups', () => {
  const fixture = utsFixture;
  const organization = '11111111-1111-4111-8111-111111111111';
  const mint = async (overrides: Partial<FixtureClaims> = {}) =>
    (await fixture).mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      sub: 'current-app-user',
      ...overrides,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateKiloToken).mockResolvedValue({ success: false, error: 'Invalid token' });
    vi.mocked(findKiloUserPepper).mockResolvedValue({
      pepper: 'worktree-pepper',
      blocked: false,
    });
    admitsInteractiveOrganizationCredential.mockResolvedValue(true);
    verifyServiceToken.mockResolvedValue({ ok: true });
  });

  async function request(
    token: string,
    {
      path,
      method = 'GET',
      headers = {},
    }: {
      path: string;
      method?: string;
      headers?: Record<string, string>;
    }
  ) {
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', authMiddleware);
    app.all('/trpc/*', c => c.json({ ok: true }));
    const pending: Promise<unknown>[] = [];
    const response = await app.request(
      path,
      { method, headers: { authorization: `Bearer ${token}`, ...headers } },
      {
        NEXTAUTH_SECRET: { get: async () => 'synthetic-legacy-secret' },
        HYPERDRIVE: { connectionString: 'postgres://fixture' },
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

  async function worktreeToken(overrides: Partial<FixtureClaims> = {}) {
    const iat = Math.floor(Date.now() / 1000);
    return mint({
      aud: 'cloud-agent-next',
      scope: WORKTREE_CHAT_SCOPE,
      sub: 'worktree-owner',
      client_id: 'kilo-web',
      iat,
      exp: iat + 240,
      ...overrides,
    });
  }

  async function mobileToken(overrides: Partial<FixtureClaims> = {}) {
    return mint({
      aud: 'kilo-api',
      scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
      sub: 'mobile-user',
      client_id: 'kilo-mobile',
      org: organization,
      ...overrides,
    });
  }

  it('overlaps user pepper and organization SSO lookups on the main UTS gate', async () => {
    let pepperFinished = false;
    let ssoStartedBeforePepperFinished = false;
    vi.mocked(findKiloUserPepper).mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
      pepperFinished = true;
      return { pepper: null, blocked: false };
    });
    admitsInteractiveOrganizationCredential.mockImplementation(async () => {
      ssoStartedBeforePepperFinished = !pepperFinished;
      return true;
    });
    const token = await mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      sub: 'current-app-user',
      client_id: 'kilo-web',
      org: organization,
    });

    const response = await request(token, {
      path: '/trpc/getSession',
      headers: { 'x-kilocode-organizationid': organization },
    });

    expect(response.status).toBe(200);
    expect(ssoStartedBeforePepperFinished).toBe(true);
  });

  it('overlaps user pepper and organization SSO lookups on the worktree-chat route', async () => {
    let pepperFinished = false;
    let ssoStartedBeforePepperFinished = false;
    vi.mocked(findKiloUserPepper).mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
      pepperFinished = true;
      return { pepper: 'worktree-pepper', blocked: false };
    });
    admitsInteractiveOrganizationCredential.mockImplementation(async () => {
      ssoStartedBeforePepperFinished = !pepperFinished;
      return true;
    });
    const token = await worktreeToken({ org: organization });

    const response = await request(token, {
      path: '/trpc/createWorktreeChat',
      method: 'POST',
      headers: { 'x-kilocode-organizationid': organization },
    });

    expect(response.status).toBe(200);
    expect(ssoStartedBeforePepperFinished).toBe(true);
  });

  it('verifies the service token first, then overlaps account and SSO lookups on pending interactions', async () => {
    let serviceFinished = false;
    let accountStartedBeforeServiceFinished = false;
    let ssoStartedBeforeServiceFinished = false;
    let accountFinished = false;
    let ssoStartedBeforeAccountFinished = false;
    verifyServiceToken.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
      serviceFinished = true;
      return { ok: true };
    });
    vi.mocked(findKiloUserPepper).mockImplementation(async () => {
      accountStartedBeforeServiceFinished = !serviceFinished;
      await new Promise(resolve => setTimeout(resolve, 0));
      accountFinished = true;
      return { pepper: null, blocked: false };
    });
    admitsInteractiveOrganizationCredential.mockImplementation(async () => {
      ssoStartedBeforeServiceFinished = !serviceFinished;
      ssoStartedBeforeAccountFinished = !accountFinished;
      return true;
    });
    const token = await mobileToken();

    const response = await request(token, {
      path: '/trpc/getPendingInteractions',
      headers: { 'x-kilocode-organizationid': organization },
    });

    expect(response.status).toBe(200);
    expect(accountStartedBeforeServiceFinished).toBe(false);
    expect(ssoStartedBeforeServiceFinished).toBe(false);
    expect(ssoStartedBeforeAccountFinished).toBe(true);
  });

  it('returns a service-token refusal without starting account or SSO lookups', async () => {
    verifyServiceToken.mockResolvedValueOnce({
      ok: false,
      status: 403,
      reason: 'denied',
      response: new Response(null, { status: 403 }),
    } as never);
    const token = await mobileToken();

    const response = await request(token, {
      path: '/trpc/getPendingInteractions',
      headers: { 'x-kilocode-organizationid': organization },
    });

    expect(response.status).toBe(403);
    expect(findKiloUserPepper).not.toHaveBeenCalled();
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
  });

  it('returns an account refusal without waiting for a slow SSO lookup', async () => {
    vi.mocked(findKiloUserPepper).mockResolvedValue(undefined);
    admitsInteractiveOrganizationCredential.mockImplementation(() => new Promise(() => undefined));
    const token = await mobileToken();

    const response = await request(token, {
      path: '/trpc/getPendingInteractions',
      headers: { 'x-kilocode-organizationid': organization },
    });

    expect(response.status).toBe(401);
  });

  it('keeps user pepper refusal ahead of an SSO refusal on the main UTS gate', async () => {
    vi.mocked(findKiloUserPepper).mockResolvedValue(undefined);
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const token = await mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      sub: 'current-app-user',
      client_id: 'kilo-web',
      org: organization,
    });

    const response = await request(token, {
      path: '/trpc/getSession',
      headers: { 'x-kilocode-organizationid': organization },
    });

    expect(response.status).toBe(401);
  });

  it('keeps a worktree pepper refusal ahead of an SSO error', async () => {
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
    admitsInteractiveOrganizationCredential.mockRejectedValue(new Error('policy read failed'));
    const token = await worktreeToken({ org: organization });

    const response = await request(token, {
      path: '/trpc/createWorktreeChat',
      method: 'POST',
      headers: { 'x-kilocode-organizationid': organization },
    });

    expect(response.status).toBe(401);
  });

  it('keeps a service-token refusal ahead of account and SSO failures on pending interactions', async () => {
    verifyServiceToken.mockResolvedValueOnce({
      ok: false,
      status: 403,
      reason: 'denied',
      response: new Response(null, { status: 403 }),
    } as never);
    vi.mocked(findKiloUserPepper).mockResolvedValue(undefined);
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const token = await mobileToken();

    const response = await request(token, {
      path: '/trpc/getPendingInteractions',
      headers: { 'x-kilocode-organizationid': organization },
    });

    expect(response.status).toBe(403);
  });

  it('keeps an account lookup error ahead of an SSO refusal on pending interactions', async () => {
    vi.mocked(findKiloUserPepper).mockRejectedValue(new Error('account query failed'));
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);
    const token = await mobileToken();

    const response = await request(token, {
      path: '/trpc/getPendingInteractions',
      headers: { 'x-kilocode-organizationid': organization },
    });

    expect(response.status).toBe(503);
  });

  it('does not consult SSO on a personal route', async () => {
    const token = await mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      sub: 'current-app-user',
      client_id: 'kilo-web',
    });

    const response = await request(token, { path: '/trpc/getSession' });

    expect(response.status).toBe(200);
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
  });

  it('does not consult SSO for a delegated non-interactive organization grant', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const token = await mint({
      aud: 'kilo-api',
      scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
      sub: 'delegated-user',
      client_id: 'https://mcp.example.com/server',
      act: { sub: 'kilo-mcp' },
      req: 'kilo-mcp',
      org: organization,
      iat,
      exp: iat + 240,
    });

    const response = await request(token, {
      path: '/trpc/getPendingInteractions',
      headers: { 'x-kilocode-organizationid': organization },
    });

    expect(response.status).toBe(200);
    expect(verifyServiceToken).toHaveBeenCalled();
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
  });

  it('does not consult SSO for header-selected listPreviewServices deferral', async () => {
    const token = await mint({
      aud: 'kilo-api',
      scope: 'kilo-api:cloud-agent.sessions.read',
      sub: 'extension-user',
      client_id: 'kilo-extension',
    });

    const response = await request(token, {
      path: '/trpc/listPreviewServices',
      headers: { 'x-kilocode-organizationid': organization },
    });

    expect(response.status).toBe(200);
    expect(admitsInteractiveOrganizationCredential).not.toHaveBeenCalled();
  });

  it('reuses cached positive scoped account and SSO decisions across requests', async () => {
    const token = await mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      sub: 'cached-user',
      client_id: 'kilo-web',
      org: organization,
    });
    const headers = { 'x-kilocode-organizationid': organization };

    expect((await request(token, { path: '/trpc/getSession', headers })).status).toBe(200);
    expect((await request(token, { path: '/trpc/getSession', headers })).status).toBe(200);
    expect(findKiloUserPepper).toHaveBeenCalledOnce();
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledOnce();
  });

  it('keys cached SSO decisions on the credential SSO facts', async () => {
    const base = {
      aud: 'cloud-agent-next' as const,
      scope: 'cloud-agent-next:sessions.read',
      sub: 'keyed-user',
      client_id: 'kilo-web',
      org: organization,
    };
    const first = await mint({ ...base, amr: ['pwd'], sso_org: 'org_workos_one' });
    const second = await mint({ ...base, amr: ['sso'], sso_org: 'org_workos_two' });
    const headers = { 'x-kilocode-organizationid': organization };

    expect((await request(first, { path: '/trpc/getSession', headers })).status).toBe(200);
    expect((await request(second, { path: '/trpc/getSession', headers })).status).toBe(200);
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledTimes(2);
  });

  it('expires scoped admission cache entries after the feed refresh interval', async () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    try {
      const token = await mint({
        aud: 'cloud-agent-next',
        scope: 'cloud-agent-next:sessions.read',
        sub: 'ttl-user',
        client_id: 'kilo-web',
        org: organization,
      });
      const headers = { 'x-kilocode-organizationid': organization };

      expect((await request(token, { path: '/trpc/getSession', headers })).status).toBe(200);
      vi.setSystemTime(start + 9_999);
      expect((await request(token, { path: '/trpc/getSession', headers })).status).toBe(200);
      expect(findKiloUserPepper).toHaveBeenCalledOnce();
      expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledOnce();

      vi.setSystemTime(start + 10_000);
      expect((await request(token, { path: '/trpc/getSession', headers })).status).toBe(200);
      expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
      expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not cache missing or blocked accounts', async () => {
    const token = await mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      sub: 'refused-account',
      client_id: 'kilo-web',
      org: organization,
    });
    const headers = { 'x-kilocode-organizationid': organization };
    vi.mocked(findKiloUserPepper).mockResolvedValue(undefined);

    expect((await request(token, { path: '/trpc/getSession', headers })).status).toBe(401);
    expect((await request(token, { path: '/trpc/getSession', headers })).status).toBe(401);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);

    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: true });
    expect((await request(token, { path: '/trpc/getSession', headers })).status).toBe(401);
    expect((await request(token, { path: '/trpc/getSession', headers })).status).toBe(401);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(4);
  });

  it('does not cache SSO refusals', async () => {
    const token = await mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      sub: 'sso-refused',
      client_id: 'kilo-web',
      org: organization,
    });
    const headers = { 'x-kilocode-organizationid': organization };
    admitsInteractiveOrganizationCredential.mockResolvedValue(false);

    const first = await request(token, { path: '/trpc/getSession', headers });
    const second = await request(token, { path: '/trpc/getSession', headers });
    expect(first.status).toBe(403);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(second.status).toBe(403);
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledTimes(2);
  });

  it('does not cache scoped account lookup errors', async () => {
    const token = await mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      sub: 'account-error-user',
      client_id: 'kilo-web',
      org: organization,
    });
    const headers = { 'x-kilocode-organizationid': organization };
    vi.mocked(findKiloUserPepper)
      .mockRejectedValueOnce(new Error('synthetic account outage'))
      .mockResolvedValue({ pepper: 'worktree-pepper', blocked: false });

    expect((await request(token, { path: '/trpc/getSession', headers })).status).toBe(503);
    expect((await request(token, { path: '/trpc/getSession', headers })).status).toBe(200);
    expect((await request(token, { path: '/trpc/getSession', headers })).status).toBe(200);
    expect(findKiloUserPepper).toHaveBeenCalledTimes(2);
  });

  it('does not cache scoped SSO lookup errors', async () => {
    const token = await mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      sub: 'sso-error-user',
      client_id: 'kilo-web',
      org: organization,
    });
    const headers = { 'x-kilocode-organizationid': organization };
    admitsInteractiveOrganizationCredential
      .mockRejectedValueOnce(new Error('synthetic policy outage'))
      .mockResolvedValue(true);

    const failed = await request(token, { path: '/trpc/getSession', headers });
    expect(failed.status).toBe(503);
    expect(failed.headers.get('cache-control')).toBe('no-store');
    expect((await request(token, { path: '/trpc/getSession', headers })).status).toBe(200);
    expect((await request(token, { path: '/trpc/getSession', headers })).status).toBe(200);
    expect(admitsInteractiveOrganizationCredential).toHaveBeenCalledTimes(2);
  });

  it('observes verified UTS and legacy user bearers and emits nothing for invalid legacy bearers', async () => {
    resetUserAuthObservation();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const observed = () =>
      info.mock.calls
        .map(call => {
          if (typeof call[0] !== 'string') return null;
          try {
            return JSON.parse(call[0]) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter(line => line?.event === USER_AUTH_OBSERVATION_EVENT);
    try {
      vi.mocked(validateKiloToken).mockResolvedValueOnce({
        success: false,
        error: 'Invalid or expired token',
      });
      const invalidLegacy = await request('invalid-legacy-bearer', { path: '/trpc/getSession' });
      expect(invalidLegacy.status).toBe(401);
      expect(observed()).toEqual([]);

      const utsToken = await mint({
        aud: 'cloud-agent-next',
        scope: 'cloud-agent-next:sessions.read',
        sub: 'current-app-user',
        client_id: 'kilo-web',
      });
      expect((await request(utsToken, { path: '/trpc/getSession' })).status).toBe(200);

      vi.mocked(validateKiloToken).mockResolvedValueOnce({
        success: true,
        userId: 'internal-user',
        token: 'internal-service-bearer',
        tokenPurpose: 'internal-service',
      });
      expect((await request('internal-service-bearer', { path: '/trpc/getSession' })).status).toBe(
        200
      );

      vi.mocked(validateKiloToken).mockResolvedValueOnce({
        success: true,
        userId: 'internal-api-user',
        token: 'internal-api-bearer',
        internalApiUse: true,
      });
      expect((await request('internal-api-bearer', { path: '/trpc/getSession' })).status).toBe(200);

      vi.mocked(validateKiloToken).mockResolvedValueOnce({
        success: true,
        userId: 'legacy-user',
        token: 'legacy-bearer',
      });
      expect((await request('legacy-bearer', { path: '/trpc/getSession' })).status).toBe(200);

      expect(observed()).toEqual([
        expect.objectContaining({
          event: USER_AUTH_OBSERVATION_EVENT,
          v: 1,
          receiver: 'cloud-agent-next',
          route: 'sessions.read',
          kind: 'uts',
          count: 1,
        }),
        expect.objectContaining({
          event: USER_AUTH_OBSERVATION_EVENT,
          v: 1,
          receiver: 'cloud-agent-next',
          route: 'sessions.read',
          kind: 'legacy',
          count: 1,
        }),
      ]);
    } finally {
      info.mockRestore();
      resetUserAuthObservation();
    }
  });
});
