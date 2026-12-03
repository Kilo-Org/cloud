import { Hono } from 'hono';
import { trpcServer } from '@hono/trpc-server';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HonoContext } from '../hono-context.js';
import type { Env } from '../types.js';
import type * as BalanceValidationModule from '../balance-validation.js';
import type * as LoggerModule from '../logger.js';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import { serviceToken, stubKeySet, testSigner } from '../internal-service-auth.test-fixture.js';
import { internalCallerMiddleware } from '../internal-caller-auth.js';

const { requireCurrentSessionAccessMock } = vi.hoisted(() => ({
  requireCurrentSessionAccessMock: vi.fn(),
}));

vi.mock('../balance-validation.js', async importOriginal => ({
  ...(await importOriginal<typeof BalanceValidationModule>()),
  validateBalanceOnly: vi.fn(),
}));

vi.mock('../logger.js', async importOriginal => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger: {
    withFields: () => ({ info: vi.fn(), warn: vi.fn() }),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../session-access.js', () => ({
  requireCurrentSessionAccess: requireCurrentSessionAccessMock,
  projectSessionAccessHttpError: () => new Response('Session access denied', { status: 403 }),
}));

const { balanceMiddleware } = await import('./balance.js');
const { validateBalanceOnly } = await import('../balance-validation.js');
const { createSessionManagementHandlers } =
  await import('../router/handlers/session-management.js');
const { internalApiProtectedProcedure, protectedProcedure, router, t } =
  await import('../router/auth.js');

const INTERNAL_API_SECRET = 'internal-api-secret';

describe('balanceMiddleware', () => {
  const env = {} as Env;
  const authority = (overrides: Partial<CloudAgentAuthority> = {}): CloudAgentAuthority => ({
    version: 1,
    ownerId: 'user-123',
    parentSessionId: 'workspace_12345678-1234-4234-8234-123456789abc',
    organizationId: null,
    authorizationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  });
  const parentTokenEnv = (getToken: (authority: CloudAgentAuthority) => Promise<string>) =>
    ({
      CLOUD_AGENT_WORKSPACE: {
        idFromName: (name: string) => name,
        get: () => ({
          getSpawnContext: async (authority: CloudAgentAuthority) => ({
            token: await getToken(authority),
          }),
        }),
      },
    }) as unknown as Env;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateBalanceOnly).mockResolvedValue({ success: true });
    requireCurrentSessionAccessMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org-current',
    });
  });

  function createApp(authority?: CloudAgentAuthority) {
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', async (c, next) => {
      c.set('userId', 'user-123');
      c.set('authToken', 'token-123');
      if (authority) c.set('cloudAgentAuthority', authority);
      await next();
    });
    app.use('/trpc/*', balanceMiddleware);
    app.post('/trpc/:procedure', c =>
      c.json({ ok: true, validatedSessionAccess: c.get('validatedSessionAccess') })
    );
    return app;
  }

  async function postTrpc(procedureName: string, body: unknown) {
    return createApp().fetch(
      new Request(`https://worker.test/trpc/${procedureName}`, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json' },
      }),
      env
    );
  }

  function createTrpcApp(authority?: CloudAgentAuthority) {
    const calls: string[] = [];
    const sendInputs: unknown[] = [];
    const testRouter = router({
      start: protectedProcedure.mutation(({ ctx }) => {
        calls.push('start');
        return { ok: true, validatedSessionAccess: ctx.validatedSessionAccess };
      }),
      prepareSession: internalApiProtectedProcedure.mutation(() => ({ ok: true })),
      updateSession: internalApiProtectedProcedure.mutation(() => ({ ok: true })),
      cleanupSession: internalApiProtectedProcedure.mutation(() => ({ ok: true })),
      initiateFromKilocodeSessionV2: t.procedure.mutation(() => {
        calls.push('initiateFromKilocodeSessionV2');
        return { ok: true };
      }),
      send: protectedProcedure
        .input(value => value)
        .mutation(({ ctx, input }) => {
          calls.push('send');
          sendInputs.push(input);
          return { ok: true, validatedSessionAccess: ctx.validatedSessionAccess };
        }),
      sendMessageV2: t.procedure
        .input(value => value)
        .mutation(({ ctx, input }) => {
          calls.push('sendMessageV2');
          sendInputs.push(input);
          return { ok: true, validatedSessionAccess: ctx.validatedSessionAccess };
        }),
      deleteSession: protectedProcedure.mutation(() => {
        calls.push('deleteSession');
        return { ok: true };
      }),
      getSandboxStatus: protectedProcedure.query(() => {
        calls.push('getSandboxStatus');
        return { ok: true };
      }),
    });

    const app = new Hono<HonoContext>();
    app.use('/trpc/*', internalCallerMiddleware);
    app.use('/trpc/*', async (c, next) => {
      c.set('userId', 'user-123');
      c.set('authToken', 'token-123');
      if (authority) c.set('cloudAgentAuthority', authority);
      await next();
    });
    app.use('/trpc/*', balanceMiddleware);
    app.use(
      '/trpc/*',
      trpcServer({
        router: testRouter,
        createContext: (_opts, c) => ({
          env: c.env,
          userId: c.get('userId'),
          authToken: c.get('authToken'),
          cloudAgentAuthority: c.get('cloudAgentAuthority'),
          codeReviewBindingAction: c.get('codeReviewBindingAction'),
          request: c.req.raw,
        }),
      })
    );
    return { app, calls, sendInputs };
  }

  async function postTrpcApp(
    app: Hono<HonoContext>,
    pathAndQuery: string,
    body: unknown,
    options: {
      headers?: Record<string, string>;
      requestEnv?: Env;
      props?: unknown;
      executionCtx?: ExecutionContext;
    } = {}
  ) {
    return app.fetch(
      new Request(`https://worker.test${pathAndQuery}`, {
        method: 'POST',
        body: typeof body === 'string' ? body : JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', ...options.headers },
      }),
      options.requestEnv ?? env,
      options.executionCtx ??
        (options.props === undefined ? undefined : ({ props: options.props } as ExecutionContext))
    );
  }

  it('uses the current parent runtime token for a scoped follow-up balance check', async () => {
    const getToken = vi.fn().mockResolvedValue('parent-runtime-token');
    const scoped = authority();
    const { app, calls } = createTrpcApp(scoped);
    const requestEnv = parentTokenEnv(getToken);

    const response = await postTrpcApp(
      app,
      '/trpc/sendMessageV2',
      {
        cloudAgentSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
        payload: { type: 'prompt', prompt: 'follow up', mode: 'code', model: 'test/model' },
      },
      { requestEnv }
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual(['sendMessageV2']);
    expect(getToken).toHaveBeenCalledWith(scoped);
    expect(validateBalanceOnly).toHaveBeenCalledWith(
      'parent-runtime-token',
      undefined,
      requestEnv,
      undefined
    );
  });

  it('uses the exact organization and parent token for an organization follow-up', async () => {
    const scoped = authority({ organizationId: 'org-scoped' });
    requireCurrentSessionAccessMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org-scoped',
    });
    const getToken = vi.fn().mockResolvedValue('parent-runtime-token');
    const { app, calls } = createTrpcApp(scoped);
    const requestEnv = parentTokenEnv(getToken);

    const response = await postTrpcApp(
      app,
      '/trpc/sendMessageV2',
      {
        cloudAgentSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
        payload: { type: 'prompt', prompt: 'follow up', mode: 'code', model: 'test/model' },
        organizationId: 'org-scoped',
      },
      { requestEnv }
    );

    expect(response.status).toBe(200);
    expect(calls).toEqual(['sendMessageV2']);
    expect(validateBalanceOnly).toHaveBeenCalledWith(
      'parent-runtime-token',
      'org-scoped',
      requestEnv,
      undefined
    );
  });

  it.each([
    ['denied', new Error('Cloud Agent parent authority denied'), 403],
    ['revoked', new Error('Cloud Agent parent authority denied'), 403],
    ['transient', new Error('Durable Object unavailable'), 503],
  ])('does not send when the parent token is %s', async (_name, error, status) => {
    const getToken = vi.fn().mockRejectedValue(error);
    const { app, calls } = createTrpcApp(authority());

    const response = await postTrpcApp(
      app,
      '/trpc/sendMessageV2',
      {
        cloudAgentSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
        payload: { type: 'prompt', prompt: 'follow up', mode: 'code', model: 'test/model' },
      },
      { requestEnv: parentTokenEnv(getToken) }
    );

    expect(response.status).toBe(status);
    expect(calls).toEqual([]);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
  });

  it('rejects a scoped follow-up whose context user is not the authority owner', async () => {
    const getToken = vi.fn().mockResolvedValue('parent-runtime-token');
    const { app, calls } = createTrpcApp(authority({ ownerId: 'other-user' }));

    const response = await postTrpcApp(
      app,
      '/trpc/sendMessageV2',
      {
        cloudAgentSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
        payload: { type: 'prompt', prompt: 'follow up', mode: 'code', model: 'test/model' },
      },
      { requestEnv: parentTokenEnv(getToken) }
    );

    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
    expect(getToken).not.toHaveBeenCalled();
  });

  it('rejects a public balance bypass header before checking a paid mutation', async () => {
    vi.mocked(validateBalanceOnly).mockResolvedValue({
      success: false,
      status: 402,
      message: 'Insufficient credits',
    });
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(
      app,
      '/trpc/start',
      {},
      {
        headers: { 'x-skip-balance-check': 'true' },
        requestEnv: { INTERNAL_API_SECRET } as Env,
      }
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: 'Balance bypass is not supported' },
    });
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('honors the skip header for an authenticated internal caller', async () => {
    vi.mocked(validateBalanceOnly).mockResolvedValue({
      success: false,
      status: 402,
      message: 'Insufficient credits',
    });
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(
      app,
      '/trpc/start',
      {},
      {
        headers: {
          'x-skip-balance-check': 'true',
          'x-internal-api-key': INTERNAL_API_SECRET,
        },
        requestEnv: { INTERNAL_API_SECRET } as Env,
      }
    );

    expect(response.status).toBe(200);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(calls).toEqual(['start']);
  });

  it.each([
    { procedure: 'initiateFromKilocodeSessionV2', mode: 'legacy-and-binding', status: 200 },
    { procedure: 'sendMessageV2', mode: 'binding-only', status: 200 },
    { procedure: 'start', mode: 'legacy-and-binding', status: 400 },
    { procedure: 'sendMessageV2', mode: undefined, status: 400 },
  ])('scopes binding balance bypass to the configured sender routes: %j', async test => {
    const { app, calls } = createTrpcApp();
    const response = await postTrpcApp(
      app,
      `/trpc/${test.procedure}`,
      {},
      {
        headers: { 'x-skip-balance-check': 'true' },
        requestEnv: { INTERNAL_API_SECRET, INTERNAL_API_CALLER_ACCEPT: test.mode } as Env,
        props: { caller: 'kilo-code-review-worker' },
      }
    );
    expect(response.status).toBe(test.status);
    expect(calls).toEqual(test.status === 200 ? [test.procedure] : []);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
  });

  it.each(['prepareSession', 'updateSession'])(
    'admits native Code Review on %s without re-reading props or reading the shared key',
    async procedure => {
      const readKey = vi.fn(() => INTERNAL_API_SECRET);
      const readProps = vi.fn(() => ({ caller: 'kilo-code-review-worker' }));
      const { app } = createTrpcApp();
      const response = await postTrpcApp(
        app,
        `/trpc/${procedure}`,
        {},
        {
          requestEnv: {
            INTERNAL_API_CALLER_ACCEPT: 'legacy-and-binding',
            get INTERNAL_API_SECRET() {
              return readKey();
            },
          } as Env,
          executionCtx: {
            get props() {
              return readProps();
            },
          } as ExecutionContext,
        }
      );
      expect(response.status).toBe(200);
      expect(readKey).not.toHaveBeenCalled();
      expect(readProps).toHaveBeenCalledOnce();
    }
  );

  it('refuses native cleanupSession and cross-call balance bypass in a batch', async () => {
    const { app, calls } = createTrpcApp();
    const options = {
      props: { caller: 'kilo-code-review-worker' },
      requestEnv: { INTERNAL_API_SECRET, INTERNAL_API_CALLER_ACCEPT: 'legacy-and-binding' } as Env,
    };
    const cleanup = await postTrpcApp(app, '/trpc/cleanupSession', {}, options);
    expect(cleanup.status).toBe(401);
    const batch = await postTrpcApp(
      app,
      '/trpc/sendMessageV2,start?batch=1',
      { 0: {}, 1: {} },
      { ...options, headers: { 'x-skip-balance-check': 'true' } }
    );
    expect(batch.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it.each([
    { props: {}, mode: 'legacy-and-binding', status: 200 },
    { props: {}, mode: 'binding-only', status: 401 },
    {
      props: { caller: 'cloudflare-webhook-agent-ingest' },
      mode: 'legacy-and-binding',
      status: 401,
    },
    { props: { caller: 'kilo-code-review-worker' }, mode: 'legacy-and-binding', status: 400 },
  ])('never falls back to the key after a refused binding on prepareSession: %j', async test => {
    const readKey = vi.fn(() => INTERNAL_API_SECRET);
    const { app } = createTrpcApp();
    const response = await postTrpcApp(
      app,
      '/trpc/prepareSession',
      {},
      {
        props: test.props,
        headers: { 'x-internal-api-key': INTERNAL_API_SECRET },
        requestEnv: {
          INTERNAL_API_CALLER_ACCEPT: test.mode,
          get INTERNAL_API_SECRET() {
            return readKey();
          },
        } as Env,
      }
    );
    expect(response.status).toBe(test.status);
    expect(readKey).toHaveBeenCalledTimes(test.status === 200 ? 1 : 0);
  });

  it('admits attested Security Agent prepareSession through the shared key', async () => {
    const readKey = vi.fn(() => INTERNAL_API_SECRET);
    const { app } = createTrpcApp();
    const response = await postTrpcApp(
      app,
      '/trpc/prepareSession',
      {},
      {
        props: { caller: 'security-auto-analysis' },
        headers: { 'x-internal-api-key': INTERNAL_API_SECRET },
        requestEnv: {
          INTERNAL_API_CALLER_ACCEPT: 'legacy-and-binding',
          get INTERNAL_API_SECRET() {
            return readKey();
          },
        } as Env,
      }
    );
    expect(response.status).toBe(200);
    expect(readKey).toHaveBeenCalledOnce();
  });

  it('requires the exact STS action without binding props and refuses token plus binding', async () => {
    const signer = await testSigner();
    stubKeySet(signer);
    try {
      const { app } = createTrpcApp();
      const headers = {
        'x-kilo-service-authorization': await serviceToken(signer, {
          scope: 'cloud-agent-next:session.prepare',
        }),
      };
      const requestEnv = {
        INTERNAL_API_CALLER_ACCEPT: 'binding-only',
        INTERNAL_CREDENTIAL_ACCEPT: 'legacy-and-sts',
        STS_ENVIRONMENT: 'production',
      } as Env;
      const valid = await postTrpcApp(app, '/trpc/prepareSession', {}, { headers, requestEnv });
      expect(valid.status).toBe(200);
      const wrongAction = await postTrpcApp(
        app,
        '/trpc/updateSession',
        {},
        { headers, requestEnv }
      );
      expect(wrongAction.status).toBe(403);
      const mixed = await postTrpcApp(
        app,
        '/trpc/prepareSession',
        {},
        {
          headers,
          requestEnv,
          props: { caller: 'kilo-code-review-worker' },
        }
      );
      expect(mixed.status).toBe(400);
      const stsOnly = await postTrpcApp(
        app,
        '/trpc/prepareSession',
        {},
        {
          requestEnv: { ...requestEnv, INTERNAL_CREDENTIAL_ACCEPT: 'sts-only' },
          props: { caller: 'kilo-code-review-worker' },
        }
      );
      expect(stsOnly.status).toBe(401);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('leaves a user-only mutation on the normal balance path', async () => {
    const { app, calls } = createTrpcApp();
    const response = await postTrpcApp(
      app,
      '/trpc/start',
      {},
      {
        requestEnv: { INTERNAL_API_CALLER_ACCEPT: 'binding-only' } as Env,
      }
    );
    expect(response.status).toBe(200);
    expect(validateBalanceOnly).toHaveBeenCalledOnce();
    expect(calls).toEqual(['start']);
  });

  it('rejects the skip header when the internal API key is invalid', async () => {
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(
      app,
      '/trpc/start',
      {},
      {
        headers: {
          'x-skip-balance-check': 'true',
          'x-internal-api-key': 'wrong',
        },
        requestEnv: { INTERNAL_API_SECRET } as Env,
      }
    );

    expect(response.status).toBe(400);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('does not reject the header on procedures that do not require balance', async () => {
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(
      app,
      '/trpc/deleteSession',
      {},
      {
        headers: { 'x-skip-balance-check': 'true' },
        requestEnv: { INTERNAL_API_SECRET } as Env,
      }
    );

    expect(response.status).toBe(200);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(calls).toEqual(['deleteSession']);
  });

  it.each([
    ['an unencoded path', '/trpc/start,send?batch=1'],
    ['a URL-encoded path', '/trpc/start%2Csend?batch=1'],
  ])('checks each input in %s against its own scope', async (_name, path) => {
    vi.mocked(validateBalanceOnly).mockImplementation(async (_token, orgId) =>
      orgId === 'org-funded'
        ? { success: true }
        : { success: false, status: 402, message: 'Insufficient credits' }
    );
    requireCurrentSessionAccessMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org-unfunded',
    });
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, path, {
      0: { options: { kilocodeOrganizationId: 'org-funded' } },
      1: { cloudAgentSessionId: 'agent-existing' },
    });

    expect(response.status).toBe(402);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', 'org-funded', env, undefined);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', 'org-unfunded', env, undefined);
    expect(calls).toEqual([]);
  });

  it('checks the input at the deferred position when empty segments precede a call', async () => {
    vi.mocked(validateBalanceOnly).mockImplementation(async (_token, orgId) =>
      orgId === 'org-funded'
        ? { success: true }
        : { success: false, status: 402, message: 'Insufficient credits' }
    );
    requireCurrentSessionAccessMock.mockImplementation(async ({ cloudAgentSessionId }) => ({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: cloudAgentSessionId === 'agent-funded' ? 'org-funded' : 'org-unfunded',
    }));
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/,,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-funded' },
      2: { cloudAgentSessionId: 'agent-unfunded' },
    });

    expect(response.status).toBe(402);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledTimes(1);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ cloudAgentSessionId: 'agent-unfunded' })
    );
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', 'org-unfunded', env, undefined);
    expect(validateBalanceOnly).not.toHaveBeenCalledWith('token-123', 'org-funded', env, undefined);
    expect(calls).toEqual([]);
  });

  it('checks the input at the deferred position when empty segments separate calls', async () => {
    vi.mocked(validateBalanceOnly).mockImplementation(async (_token, orgId) =>
      orgId === 'org-funded'
        ? { success: true }
        : { success: false, status: 402, message: 'Insufficient credits' }
    );
    requireCurrentSessionAccessMock.mockImplementation(async ({ cloudAgentSessionId }) => ({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: cloudAgentSessionId === 'agent-funded' ? 'org-funded' : 'org-unfunded',
    }));
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/send,,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-funded' },
      2: { cloudAgentSessionId: 'agent-unfunded' },
    });

    expect(response.status).toBe(402);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ cloudAgentSessionId: 'agent-funded' })
    );
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ cloudAgentSessionId: 'agent-unfunded' })
    );
    expect(calls).toEqual([]);
  });

  it('executes a deferred call with the input its balance validation checked', async () => {
    const { app, calls, sendInputs } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/,,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-funded' },
      2: { cloudAgentSessionId: 'agent-executed' },
    });

    expect(response.status).toBe(207);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', 'org-current', env, undefined);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledTimes(1);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ cloudAgentSessionId: 'agent-executed' })
    );
    expect(calls).toEqual(['send']);
    expect(sendInputs).toEqual([{ cloudAgentSessionId: 'agent-executed' }]);
  });

  it('keeps a trailing empty segment from shifting an earlier call', async () => {
    const { app, calls, sendInputs } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/send,?batch=1', {
      0: { cloudAgentSessionId: 'agent-executed' },
    });

    expect(response.status).toBe(207);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', 'org-current', env, undefined);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ cloudAgentSessionId: 'agent-executed' })
    );
    expect(calls).toEqual(['send']);
    expect(sendInputs).toEqual([{ cloudAgentSessionId: 'agent-executed' }]);
  });

  it('does not let a funded personal input authorize an unfunded organization input', async () => {
    vi.mocked(validateBalanceOnly).mockImplementation(async (_token, orgId) =>
      orgId === undefined
        ? { success: true }
        : { success: false, status: 402, message: 'Insufficient credits' }
    );
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/start,start?batch=1', {
      0: {},
      1: { options: { kilocodeOrganizationId: 'org-unfunded' } },
    });

    expect(response.status).toBe(402);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', undefined, env, undefined);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', 'org-unfunded', env, undefined);
    expect(calls).toEqual([]);
  });

  it('does not let a funded organization input authorize an unfunded personal input', async () => {
    vi.mocked(validateBalanceOnly).mockImplementation(async (_token, orgId) =>
      orgId === 'org-funded'
        ? { success: true }
        : { success: false, status: 402, message: 'Insufficient credits' }
    );
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/start,start?batch=1', {
      0: { options: { kilocodeOrganizationId: 'org-funded' } },
      1: {},
    });

    expect(response.status).toBe(402);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', 'org-funded', env, undefined);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', undefined, env, undefined);
    expect(calls).toEqual([]);
  });

  it('checks only the mutation in a read/mutation batch', async () => {
    const { app } = createTrpcApp();

    await postTrpcApp(app, '/trpc/getSandboxStatus,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-read' },
      1: { cloudAgentSessionId: 'agent-send' },
    });

    expect(validateBalanceOnly).toHaveBeenCalledTimes(1);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', 'org-current', env, undefined);
  });

  it('uses each session organization in a batch of session mutations', async () => {
    vi.mocked(validateBalanceOnly).mockImplementation(async (_token, orgId) =>
      orgId === 'org-a'
        ? { success: true }
        : { success: false, status: 402, message: 'Insufficient credits' }
    );
    requireCurrentSessionAccessMock.mockImplementation(async ({ cloudAgentSessionId }) => ({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: cloudAgentSessionId === 'agent-a' ? 'org-a' : 'org-b',
    }));
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/send,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-a' },
      1: { cloudAgentSessionId: 'agent-b' },
    });

    expect(response.status).toBe(402);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', 'org-a', env, undefined);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', 'org-b', env, undefined);
    expect(calls).toEqual([]);
  });

  it.each([
    ['a non-object batch body', ['start']],
    ['a missing input for a paid procedure', { 1: {} }],
    ['a non-object input for a paid procedure', { 0: 'start' }],
    ['invalid JSON', '{'],
  ])('rejects %s without checking balance', async (_name, body) => {
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/start?batch=1', body);

    expect(response.status).toBe(400);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('does not use a top-level organization for start balance scope', async () => {
    const { app } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/start', {
      kilocodeOrganizationId: 'org-top-level',
    });

    expect(response.status).toBe(200);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', undefined, env, undefined);
  });

  it('does not apply balance to a read with the header present', async () => {
    const { app, calls } = createTrpcApp();
    const input = encodeURIComponent(JSON.stringify({ cloudAgentSessionId: 'agent-read' }));

    const response = await app.fetch(
      new Request(`https://worker.test/trpc/getSandboxStatus?input=${input}`, {
        headers: { 'x-skip-balance-check': 'true' },
      }),
      { INTERNAL_API_SECRET } as Env
    );

    expect(response.status).toBe(200);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(calls).toEqual(['getSandboxStatus']);
  });

  it('serves the real passive status query without credits or a balance bypass', async () => {
    vi.mocked(validateBalanceOnly).mockResolvedValue({
      success: false,
      status: 402,
      message: 'Insufficient credits',
    });
    const snapshot = {
      status: 'sleeping',
      provider: 'Cloudflare',
      observedAt: Date.now(),
      detailCode: 'sandbox_stopped',
      inactivityTimeoutMs: 300_000,
      estimatedSleepAt: null,
    };
    const getSandboxStatus = vi.fn().mockResolvedValue(snapshot);
    const legacyLookup = vi.fn();
    const sandboxLookup = vi.fn(() => ({ getSandboxStatus }));
    const statusEnv = {
      SANDBOX_SESSION: { idFromName: (name: string) => name, get: sandboxLookup },
      CLOUD_AGENT_SESSION: { idFromName: legacyLookup, get: legacyLookup },
    } as unknown as Env;
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', async (c, next) => {
      c.set('userId', 'user-123');
      c.set('authToken', 'token-123');
      await next();
    });
    app.use('/trpc/*', balanceMiddleware);
    app.use(
      '/trpc/*',
      trpcServer({
        router: router({ getSandboxStatus: createSessionManagementHandlers().getSandboxStatus }),
        createContext: (_opts, c) => ({
          env: c.env,
          userId: c.get('userId'),
          authToken: c.get('authToken'),
          request: c.req.raw,
        }),
      })
    );
    const input = encodeURIComponent(
      JSON.stringify({
        cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
      })
    );
    const request = () => new Request(`https://worker.test/trpc/getSandboxStatus?input=${input}`);
    const response = await app.fetch(request(), statusEnv);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ result: { data: snapshot } });
    expect(getSandboxStatus).toHaveBeenCalledTimes(1);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledTimes(1);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(legacyLookup).not.toHaveBeenCalled();

    requireCurrentSessionAccessMock.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' })
    );
    const denied = await app.fetch(request(), statusEnv);
    expect(denied.status).toBe(403);
    expect(getSandboxStatus).toHaveBeenCalledTimes(1);
    expect(sandboxLookup).toHaveBeenCalledTimes(1);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
  });

  it.each(['start', 'send', 'sendMessageV2', 'initiateFromKilocodeSessionV2'])(
    'still rejects paid %s execution without credits',
    async procedure => {
      vi.mocked(validateBalanceOnly).mockResolvedValue({
        success: false,
        status: 402,
        message: 'Insufficient credits',
      });
      const response = await postTrpc(procedure, {
        cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
      });
      expect(response.status).toBe(402);
      if (procedure !== 'start') expect(requireCurrentSessionAccessMock).toHaveBeenCalledTimes(1);
      expect(validateBalanceOnly).toHaveBeenCalledTimes(1);
    }
  );

  it('still checks execution ownership before the paid send balance', async () => {
    requireCurrentSessionAccessMock.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' })
    );
    const response = await postTrpc('send', {
      cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
    });
    expect(response.status).toBe(403);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
  });

  it('returns non-retryable clientError for insufficient credits', async () => {
    vi.mocked(validateBalanceOnly).mockResolvedValue({
      success: false,
      status: 402,
      message: 'Insufficient credits',
    });

    const response = await postTrpc('start', {});
    const body: any = await response.json();

    expect(body.error.data.clientError).toEqual({
      code: 'PAYMENT_REQUIRED',
      message: 'Insufficient credits',
      retryable: false,
    });
  });

  it('returns retryable clientError for balance infrastructure failures', async () => {
    vi.mocked(validateBalanceOnly).mockResolvedValue({
      success: false,
      status: 500,
      message: 'Failed to verify balance',
    });

    const response = await postTrpc('start', {});
    const body: any = await response.json();

    expect(body.error.data.clientError).toEqual({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to verify balance',
      retryable: true,
    });
  });

  it('uses nested start organization context for balance validation', async () => {
    const orgId = '11111111-2222-3333-4444-555555555555';

    const response = await postTrpc('start', {
      prompt: 'Start a cloud agent session',
      options: {
        kilocodeOrganizationId: orgId,
      },
    });

    expect(response.status).toBe(200);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', orgId, env, undefined);
  });

  it('validates caller-supplied organization context against the stored session scope', async () => {
    const response = await postTrpc('send', {
      cloudAgentSessionId: 'agent-existing',
      kilocodeOrganizationId: 'org-requested',
    });

    expect(response.status).toBe(200);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith({
      env,
      kiloUserId: 'user-123',
      cloudAgentSessionId: 'agent-existing',
      expectedOrganizationId: 'org-requested',
    });
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', 'org-current', env, undefined);
    await expect(response.json()).resolves.toMatchObject({
      validatedSessionAccess: {
        kiloUserId: 'user-123',
        cloudAgentSessionId: 'agent-existing',
        kiloSessionId: 'ses_12345678901234567890123456',
        organizationId: 'org-current',
      },
    });
  });
});
