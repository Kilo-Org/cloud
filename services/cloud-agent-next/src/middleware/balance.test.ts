import { Hono } from 'hono';
import { trpcServer } from '@hono/trpc-server';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HonoContext } from '../hono-context.js';
import type { Env } from '../types.js';
import type * as BalanceValidationModule from '../balance-validation.js';
import type * as LoggerModule from '../logger.js';
import type * as SessionAccessModule from '../session-access.js';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import { BALANCE_BYPASS_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { serviceToken, stubKeySet, testSigner } from '../internal-service-auth.test-fixture.js';

const {
  requireCurrentSessionAccessMock,
  resolveCurrentSessionsAccessMock,
  validateUtsWriteAdmissionMock,
  validateUtsPrepareAdmissionMock,
  loggerWarnMock,
} = vi.hoisted(() => ({
  requireCurrentSessionAccessMock: vi.fn(),
  resolveCurrentSessionsAccessMock: vi.fn(),
  validateUtsWriteAdmissionMock: vi.fn(),
  validateUtsPrepareAdmissionMock: vi.fn(),
  loggerWarnMock: vi.fn(),
}));

let actualRequireCurrentSessionAccess:
  | typeof SessionAccessModule.requireCurrentSessionAccess
  | undefined;

vi.mock('../uts-write-admission.js', () => ({
  validateUtsWriteAdmission: validateUtsWriteAdmissionMock,
  validateUtsPrepareAdmission: validateUtsPrepareAdmissionMock,
}));

vi.mock('../balance-validation.js', async importOriginal => ({
  ...(await importOriginal<typeof BalanceValidationModule>()),
  validateBalanceOnly: vi.fn(),
}));

vi.mock('../logger.js', async importOriginal => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger: {
    withFields: (fields: unknown) => ({
      info: vi.fn(),
      warn: (message: unknown) => loggerWarnMock(fields, message),
    }),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../session-access.js', async importOriginal => {
  const original = await importOriginal<typeof SessionAccessModule>();
  actualRequireCurrentSessionAccess = original.requireCurrentSessionAccess;
  return {
    ...original,
    requireCurrentSessionAccess: requireCurrentSessionAccessMock,
    resolveCurrentSessionsAccess: resolveCurrentSessionsAccessMock,
    projectSessionAccessHttpError: (error: unknown) =>
      error instanceof TRPCError && error.code === 'FORBIDDEN'
        ? new Response('Session access denied', { status: 403 })
        : new Response('Session access is temporarily unavailable', { status: 503 }),
  };
});

const { balanceMiddleware, MAX_SESSION_ACCESS_PAGE_SIZE } = await import('./balance.js');
const { validateBalanceOnly } = await import('../balance-validation.js');
const { createSessionManagementHandlers } =
  await import('../router/handlers/session-management.js');
const { internalApiProtectedProcedure, protectedProcedure, router, t } =
  await import('../router/auth.js');

const INTERNAL_API_SECRET = 'internal-api-secret';
const stsSigner = await testSigner();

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
    resolveCurrentSessionsAccessMock.mockImplementation(
      async ({ cloudAgentSessionIds }: { cloudAgentSessionIds: readonly string[] }) =>
        new Map(
          cloudAgentSessionIds.map(sessionId => [
            sessionId,
            {
              kiloSessionId: 'ses_12345678901234567890123456',
              organizationId: 'org-current',
            },
          ])
        )
    );
    validateUtsWriteAdmissionMock.mockResolvedValue({ success: true });
    validateUtsPrepareAdmissionMock.mockResolvedValue({ success: true });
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

  function createTrpcApp(
    authority?: CloudAgentAuthority,
    legacyTokenOrganizationId?: string,
    hostedTenant?: { organizationId: string | null }
  ) {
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
      reuseAccess: protectedProcedure
        .input(value => value as { cloudAgentSessionId: string })
        .mutation(async ({ ctx, input }) => {
          calls.push('reuseAccess');
          return actualRequireCurrentSessionAccess!({
            env: ctx.env,
            kiloUserId: ctx.userId,
            cloudAgentSessionId: input.cloudAgentSessionId,
            validatedSessionAccess: ctx.validatedSessionAccess,
          });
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
    app.use('/trpc/*', async (c, next) => {
      c.set('userId', 'user-123');
      c.set('authToken', 'token-123');
      if (authority) c.set('cloudAgentAuthority', authority);
      if (legacyTokenOrganizationId) c.set('legacyTokenOrganizationId', legacyTokenOrganizationId);
      if (hostedTenant !== undefined) c.set('hostedTenant', hostedTenant);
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
          legacyTokenOrganizationId: c.get('legacyTokenOrganizationId'),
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

  function createPrepareSessionApp(
    options: {
      utsPrepareBearer?: string;
      utsSessionReaderOrganizationId?: string;
      authority?: CloudAgentAuthority;
    } = {}
  ) {
    const calls: string[] = [];
    const testRouter = router({
      prepareSession: t.procedure
        .input(value => value)
        .mutation(({ input }) => {
          calls.push('prepareSession');
          return { ok: true, input };
        }),
    });
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', async (c, next) => {
      c.set('userId', 'user-123');
      if (options.utsPrepareBearer !== undefined) {
        c.set('utsPrepareBearer', options.utsPrepareBearer);
        c.set('utsSessionReaderUserId', 'user-123');
        if (options.utsSessionReaderOrganizationId !== undefined) {
          c.set('utsSessionReaderOrganizationId', options.utsSessionReaderOrganizationId);
        }
      } else {
        c.set('authToken', 'token-123');
      }
      if (options.authority) c.set('cloudAgentAuthority', options.authority);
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
          utsPrepareBearer: c.get('utsPrepareBearer'),
          cloudAgentAuthority: c.get('cloudAgentAuthority'),
          request: c.req.raw,
        }),
      })
    );
    return { app, calls };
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

  it('requires the exact STS action and refuses a token beside the shared key', async () => {
    stubKeySet(stsSigner);
    try {
      const { app } = createTrpcApp();
      const headers = {
        'x-kilo-service-authorization': await serviceToken(stsSigner, {
          scope: 'cloud-agent-next:session.prepare',
        }),
      };
      const requestEnv = {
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
          headers: { ...headers, 'x-internal-api-key': INTERNAL_API_SECRET },
          requestEnv,
        }
      );
      expect(mixed.status).toBe(400);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['autoInitiate is true', { autoInitiate: true }, true],
    ['autoInitiate is false', { autoInitiate: false }, false],
    ['autoInitiate is omitted', {}, false],
    [
      'workspaceContinuation is true',
      { workspaceContinuation: true, cloneFromKiloSessionId: 'ses_12345678901234567890123456' },
      false,
    ],
  ])('validates prepareSession balance only when %s', async (_name, body, expectedBalanceCheck) => {
    vi.mocked(validateBalanceOnly).mockResolvedValue({
      success: false,
      status: 402,
      message: 'Insufficient credits',
    });
    const { app, calls } = createPrepareSessionApp();

    const response = await postTrpcApp(app, '/trpc/prepareSession', {
      kilocodeOrganizationId: '11111111-1111-4111-8111-111111111111',
      ...body,
    });

    if (expectedBalanceCheck) {
      expect(response.status).toBe(402);
      expect(validateBalanceOnly).toHaveBeenCalledWith(
        'token-123',
        '11111111-1111-4111-8111-111111111111',
        env,
        undefined
      );
      expect(calls).toEqual([]);
    } else {
      expect(response.status).toBe(200);
      expect(validateBalanceOnly).not.toHaveBeenCalled();
      expect(calls).toEqual(['prepareSession']);
    }
  });

  it('honors a valid internal balance skip for an immediate prepare', async () => {
    vi.mocked(validateBalanceOnly).mockResolvedValue({
      success: false,
      status: 402,
      message: 'Insufficient credits',
    });
    const { app, calls } = createPrepareSessionApp();

    const response = await postTrpcApp(
      app,
      '/trpc/prepareSession',
      { autoInitiate: true },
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
    expect(calls).toEqual(['prepareSession']);
  });

  it('admits the verified STS action balance skip for an immediate prepare', async () => {
    stubKeySet(stsSigner);
    try {
      vi.mocked(validateBalanceOnly).mockResolvedValue({
        success: false,
        status: 402,
        message: 'Insufficient credits',
      });
      const { app, calls } = createPrepareSessionApp();
      const headers = {
        'x-skip-balance-check': 'true',
        'x-kilo-service-authorization': await serviceToken(stsSigner, {
          scope: 'cloud-agent-next:session.prepare',
        }),
        [BALANCE_BYPASS_AUTHORIZATION_HEADER]: await serviceToken(stsSigner, {
          scope: 'cloud-agent-next:balance.bypass',
        }),
      };

      const response = await postTrpcApp(
        app,
        '/trpc/prepareSession',
        { autoInitiate: true },
        { headers, requestEnv: { STS_ENVIRONMENT: 'production' } as Env }
      );

      expect(response.status).toBe(200);
      expect(validateBalanceOnly).not.toHaveBeenCalled();
      expect(calls).toEqual(['prepareSession']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('defers an immediate prepare with a Cloud Agent authority to preflight', async () => {
    const getToken = vi.fn().mockResolvedValue('parent-runtime-token');
    const { app, calls } = createPrepareSessionApp({ authority: authority() });

    const response = await postTrpcApp(
      app,
      '/trpc/prepareSession',
      { autoInitiate: true },
      { requestEnv: parentTokenEnv(getToken) }
    );

    expect(response.status).toBe(200);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(getToken).not.toHaveBeenCalled();
    expect(calls).toEqual(['prepareSession']);
  });

  it('rejects an immediate prepare under a kilo-api prepare grant without credits', async () => {
    validateUtsPrepareAdmissionMock.mockResolvedValue({
      success: false,
      status: 402,
      message: 'Insufficient credits',
    });
    const { app, calls } = createPrepareSessionApp({
      utsPrepareBearer: 'prepare-bearer',
      utsSessionReaderOrganizationId: '11111111-1111-4111-8111-111111111111',
    });

    const response = await postTrpcApp(app, '/trpc/prepareSession', {
      autoInitiate: true,
      kilocodeOrganizationId: '11111111-1111-4111-8111-111111111111',
      model: 'kilo/vendor/model',
    });

    expect(response.status).toBe(402);
    expect(validateUtsPrepareAdmissionMock).toHaveBeenCalledWith({
      env,
      bearer: 'prepare-bearer',
      organizationId: '11111111-1111-4111-8111-111111111111',
      requiresBalance: true,
      modelId: 'kilo/vendor/model',
    });
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('leaves the model unset for an immediate prepare with a command initial turn', async () => {
    const { app, calls } = createPrepareSessionApp({
      utsPrepareBearer: 'prepare-bearer',
      utsSessionReaderOrganizationId: '11111111-1111-4111-8111-111111111111',
    });

    const response = await postTrpcApp(app, '/trpc/prepareSession', {
      autoInitiate: true,
      kilocodeOrganizationId: '11111111-1111-4111-8111-111111111111',
      model: 'kilo-auto/free',
      initialPayload: { type: 'command', command: 'review' },
    });

    expect(response.status).toBe(200);
    expect(validateUtsPrepareAdmissionMock).toHaveBeenCalledWith({
      env,
      bearer: 'prepare-bearer',
      organizationId: '11111111-1111-4111-8111-111111111111',
      requiresBalance: true,
      modelId: undefined,
    });
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(calls).toEqual(['prepareSession']);
  });

  it('rejects an immediate prepare whose organization differs from the prepare grant', async () => {
    const { app, calls } = createPrepareSessionApp({
      utsPrepareBearer: 'prepare-bearer',
      utsSessionReaderOrganizationId: '11111111-1111-4111-8111-111111111111',
    });

    const response = await postTrpcApp(app, '/trpc/prepareSession', {
      autoInitiate: true,
      kilocodeOrganizationId: '22222222-2222-4222-8222-222222222222',
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: 'Organization does not match the credential' },
    });
    expect(validateUtsPrepareAdmissionMock).not.toHaveBeenCalled();
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('allows an immediate prepare under a funded kilo-api prepare grant', async () => {
    const { app, calls } = createPrepareSessionApp({
      utsPrepareBearer: 'prepare-bearer',
      utsSessionReaderOrganizationId: '11111111-1111-4111-8111-111111111111',
    });

    const response = await postTrpcApp(app, '/trpc/prepareSession', {
      autoInitiate: true,
      kilocodeOrganizationId: '11111111-1111-4111-8111-111111111111',
    });

    expect(response.status).toBe(200);
    expect(validateUtsPrepareAdmissionMock).toHaveBeenCalledWith({
      env,
      bearer: 'prepare-bearer',
      organizationId: '11111111-1111-4111-8111-111111111111',
      requiresBalance: true,
      modelId: undefined,
    });
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(calls).toEqual(['prepareSession']);
  });

  it('checks a personal prepare grant against the personal payer', async () => {
    const { app, calls } = createPrepareSessionApp({ utsPrepareBearer: 'prepare-bearer' });

    const response = await postTrpcApp(app, '/trpc/prepareSession', { autoInitiate: true });

    expect(response.status).toBe(200);
    expect(validateUtsPrepareAdmissionMock).toHaveBeenCalledWith({
      env,
      bearer: 'prepare-bearer',
      organizationId: null,
      requiresBalance: true,
      modelId: undefined,
    });
    expect(calls).toEqual(['prepareSession']);
  });

  it('leaves a split prepare under a kilo-api prepare grant unchecked', async () => {
    validateUtsPrepareAdmissionMock.mockResolvedValue({
      success: false,
      status: 402,
      message: 'Insufficient credits',
    });
    const { app, calls } = createPrepareSessionApp({
      utsPrepareBearer: 'prepare-bearer',
      utsSessionReaderOrganizationId: '11111111-1111-4111-8111-111111111111',
    });

    const response = await postTrpcApp(app, '/trpc/prepareSession', {
      kilocodeOrganizationId: '11111111-1111-4111-8111-111111111111',
    });

    expect(response.status).toBe(200);
    expect(validateUtsPrepareAdmissionMock).not.toHaveBeenCalled();
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(calls).toEqual(['prepareSession']);
  });

  it('leaves a user-only mutation on the normal balance path', async () => {
    const { app, calls } = createTrpcApp();
    const response = await postTrpcApp(app, '/trpc/start', {}, {});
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
    resolveCurrentSessionsAccessMock.mockImplementation(
      async ({ cloudAgentSessionIds }: { cloudAgentSessionIds: readonly string[] }) =>
        new Map(
          cloudAgentSessionIds.map(sessionId => [
            sessionId,
            {
              kiloSessionId: 'ses_12345678901234567890123456',
              organizationId: sessionId === 'agent-funded' ? 'org-funded' : 'org-unfunded',
            },
          ])
        )
    );
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/send,,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-funded' },
      2: { cloudAgentSessionId: 'agent-unfunded' },
    });

    expect(response.status).toBe(402);
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledTimes(1);
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledWith({
      env,
      kiloUserId: 'user-123',
      cloudAgentSessionIds: ['agent-funded', 'agent-unfunded'],
      expectedOrganizationId: undefined,
    });
    expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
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

  it('checks every mutation in a batch request with batch=1', async () => {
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

  it('validates the inner start organization scope for a single-procedure batch with batch=1', async () => {
    vi.mocked(validateBalanceOnly).mockImplementation(async (_token, orgId) =>
      orgId === 'org-unfunded'
        ? { success: false, status: 402, message: 'Insufficient credits' }
        : { success: true }
    );
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/start?batch=1', {
      0: { options: { kilocodeOrganizationId: 'org-unfunded' } },
    });

    expect(response.status).toBe(402);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', 'org-unfunded', env, undefined);
    expect(validateBalanceOnly).not.toHaveBeenCalledWith('token-123', undefined, env, undefined);
    expect(calls).toEqual([]);
  });

  it.each(['true', '0', '1,', 'false', ''])(
    'validates the top-level start organization scope for a single-procedure request with batch=%s',
    async batch => {
      vi.mocked(validateBalanceOnly).mockImplementation(async (_token, orgId) =>
        orgId === 'org-unfunded'
          ? { success: false, status: 402, message: 'Insufficient credits' }
          : { success: true }
      );
      const { app, calls } = createTrpcApp();

      const response = await postTrpcApp(app, `/trpc/start?batch=${encodeURIComponent(batch)}`, {
        options: { kilocodeOrganizationId: 'org-unfunded' },
      });

      expect(response.status).toBe(402);
      expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', 'org-unfunded', env, undefined);
      expect(calls).toEqual([]);
    }
  );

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
    resolveCurrentSessionsAccessMock.mockImplementation(
      async ({ cloudAgentSessionIds }: { cloudAgentSessionIds: readonly string[] }) =>
        new Map(
          cloudAgentSessionIds.map(sessionId => [
            sessionId,
            {
              kiloSessionId: 'ses_12345678901234567890123456',
              organizationId: sessionId === 'agent-a' ? 'org-a' : 'org-b',
            },
          ])
        )
    );
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/send,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-a' },
      1: { cloudAgentSessionId: 'agent-b' },
    });

    expect(response.status).toBe(402);
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledTimes(1);
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledWith({
      env,
      kiloUserId: 'user-123',
      cloudAgentSessionIds: ['agent-a', 'agent-b'],
      expectedOrganizationId: undefined,
    });
    expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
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

  it('enforces an organization-bound legacy token on session-scoped mutations', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    requireCurrentSessionAccessMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId,
    });
    const { app, calls } = createTrpcApp(undefined, organizationId);

    const response = await postTrpcApp(app, '/trpc/sendMessageV2', {
      cloudAgentSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      payload: { type: 'prompt', prompt: 'follow up', mode: 'code', model: 'test/model' },
    });

    expect(response.status).toBe(200);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith({
      env,
      kiloUserId: 'user-123',
      cloudAgentSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      expectedOrganizationId: organizationId,
    });
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', organizationId, env, undefined);
    expect(calls).toEqual(['sendMessageV2']);
  });

  it('does not log hosted CLI send events for an organization-bound legacy token', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    requireCurrentSessionAccessMock.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' })
    );
    const { app, calls } = createTrpcApp(undefined, organizationId);

    const response = await postTrpcApp(app, '/trpc/sendMessageV2', {
      cloudAgentSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      payload: { type: 'prompt', prompt: 'follow up', mode: 'code', model: 'test/model' },
    });

    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
    const hostedCliEvents = loggerWarnMock.mock.calls.filter(([fields]) => {
      if (typeof fields !== 'object' || fields === null) return false;
      const event = (fields as { event?: unknown }).event;
      return typeof event === 'string' && event.startsWith('cloud_agent_next_hosted_cli_send');
    });
    expect(hostedCliEvents).toEqual([]);
  });

  it('rejects a non-session mutation that escapes an organization-bound legacy token before balance', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const otherOrganizationId = '22222222-2222-4222-8222-222222222222';
    const { app, calls } = createTrpcApp(undefined, organizationId);

    for (const input of [{}, { options: { kilocodeOrganizationId: otherOrganizationId } }]) {
      const response = await postTrpcApp(app, '/trpc/start', input);
      expect(response.status).toBe(403);
    }
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('accepts a matching organization scope for an organization-bound legacy token', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const { app } = createTrpcApp(undefined, organizationId);

    const response = await postTrpcApp(app, '/trpc/start', {
      options: { kilocodeOrganizationId: organizationId.toUpperCase() },
    });

    expect(response.status).toBe(200);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', organizationId, env, undefined);
  });

  it('overlaps balance validation with session access for an organization-bound legacy token', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    let resolveAccess!: (access: { kiloSessionId: string; organizationId: string }) => void;
    const accessStarted = new Promise<void>(resolve => {
      requireCurrentSessionAccessMock.mockImplementationOnce(() => {
        resolve();
        return new Promise(resolveAccessPromise => {
          resolveAccess = resolveAccessPromise;
        });
      });
    });
    const { app, calls } = createTrpcApp(undefined, organizationId.toUpperCase());

    const responsePromise = postTrpcApp(app, '/trpc/send', {
      cloudAgentSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    await accessStarted;
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', organizationId, env, undefined);

    resolveAccess({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId,
    });
    const response = await responsePromise;

    expect(response.status).toBe(200);
    expect(calls).toEqual(['send']);
  });

  it('overlaps balance validation with session access for a personal hosted CLI tenant', async () => {
    let resolveAccess!: (access: { kiloSessionId: string; organizationId: null }) => void;
    const accessStarted = new Promise<void>(resolve => {
      requireCurrentSessionAccessMock.mockImplementationOnce(() => {
        resolve();
        return new Promise(resolveAccessPromise => {
          resolveAccess = resolveAccessPromise;
        });
      });
    });
    const { app, calls } = createTrpcApp(undefined, undefined, { organizationId: null });

    const responsePromise = postTrpcApp(app, '/trpc/send', {
      cloudAgentSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    await accessStarted;
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith({
      env,
      kiloUserId: 'user-123',
      cloudAgentSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      expectedOrganizationId: null,
    });
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', undefined, env, undefined);

    resolveAccess({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
    });
    const response = await responsePromise;

    expect(response.status).toBe(200);
    expect(calls).toEqual(['send']);
  });

  it('prefers session access denial over a concurrent balance failure for a tenant-bound credential', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    vi.mocked(validateBalanceOnly).mockResolvedValue({
      success: false,
      status: 402,
      message: 'Insufficient credits',
    });
    requireCurrentSessionAccessMock.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' })
    );
    const { app, calls } = createTrpcApp(undefined, undefined, { organizationId });

    const response = await postTrpcApp(app, '/trpc/send', {
      cloudAgentSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });

    expect(response.status).toBe(403);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', organizationId, env, undefined);
    expect(calls).toEqual([]);
  });

  it('overlaps workspace spawn context and parent balance checks with session access', async () => {
    const order: string[] = [];
    const getToken = vi.fn(async () => {
      order.push('token');
      return 'parent-runtime-token';
    });
    vi.mocked(validateBalanceOnly).mockImplementation(async () => {
      order.push('balance');
      return { success: true };
    });
    requireCurrentSessionAccessMock.mockImplementationOnce(async () => {
      order.push('access-start');
      await new Promise(resolve => setTimeout(resolve, 0));
      order.push('access-end');
      return {
        kiloSessionId: 'ses_12345678901234567890123456',
        organizationId: 'org-current',
      };
    });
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

    expect(response.status).toBe(200);
    expect(getToken).toHaveBeenCalledOnce();
    expect(validateBalanceOnly).toHaveBeenCalledOnce();
    expect(order.indexOf('token')).toBeGreaterThan(-1);
    expect(order.indexOf('balance')).toBeGreaterThan(-1);
    expect(order.indexOf('token')).toBeLessThan(order.indexOf('access-end'));
    expect(order.indexOf('balance')).toBeLessThan(order.indexOf('access-end'));
    expect(calls).toEqual(['sendMessageV2']);
  });

  it('bounds concurrent call validation to a four-call sliding window in a large batch', async () => {
    let active = 0;
    let maxActive = 0;
    requireCurrentSessionAccessMock.mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 0));
      active -= 1;
      return {
        kiloSessionId: 'ses_12345678901234567890123456',
        organizationId: 'org-current',
      };
    });
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/send,send,send,send,send,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-0', kilocodeOrganizationId: 'org-0' },
      1: { cloudAgentSessionId: 'agent-1', kilocodeOrganizationId: 'org-1' },
      2: { cloudAgentSessionId: 'agent-2', kilocodeOrganizationId: 'org-2' },
      3: { cloudAgentSessionId: 'agent-3', kilocodeOrganizationId: 'org-3' },
      4: { cloudAgentSessionId: 'agent-4', kilocodeOrganizationId: 'org-4' },
      5: { cloudAgentSessionId: 'agent-5', kilocodeOrganizationId: 'org-5' },
    });

    expect(response.status).toBe(200);
    expect(maxActive).toBe(4);
    expect(calls).toEqual(['send', 'send', 'send', 'send', 'send', 'send']);
  });

  it('stops launching queued calls after an in-flight failure', async () => {
    const started: string[] = [];
    requireCurrentSessionAccessMock.mockImplementation(async ({ cloudAgentSessionId }) => {
      started.push(cloudAgentSessionId);
      if (cloudAgentSessionId === 'agent-0') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
      }
      return {
        kiloSessionId: 'ses_12345678901234567890123456',
        organizationId: 'org-current',
      };
    });
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/send,send,send,send,send,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-0', kilocodeOrganizationId: 'org-0' },
      1: { cloudAgentSessionId: 'agent-1', kilocodeOrganizationId: 'org-1' },
      2: { cloudAgentSessionId: 'agent-2', kilocodeOrganizationId: 'org-2' },
      3: { cloudAgentSessionId: 'agent-3', kilocodeOrganizationId: 'org-3' },
      4: { cloudAgentSessionId: 'agent-4', kilocodeOrganizationId: 'org-4' },
      5: { cloudAgentSessionId: 'agent-5', kilocodeOrganizationId: 'org-5' },
    });

    expect(response.status).toBe(403);
    expect(started).toEqual(['agent-0', 'agent-1', 'agent-2', 'agent-3']);
    expect(calls).toEqual([]);
  });

  it('maps unbound write admission rejections to a retryable 503', async () => {
    validateUtsWriteAdmissionMock.mockRejectedValueOnce(new Error('malformed backend URL'));
    const app = new Hono<HonoContext>();
    app.use('/trpc/*', async (c, next) => {
      c.set('userId', 'user-123');
      c.set('authToken', 'token-123');
      c.set('utsWriteBearer', 'uts-bearer');
      c.set('utsSessionReaderUserId', 'user-123');
      await next();
    });
    app.use('/trpc/*', balanceMiddleware);
    app.post('/trpc/:procedure', c => c.json({ ok: true }));

    const response = await app.fetch(
      new Request('https://worker.test/trpc/initiateFromKilocodeSessionV2', {
        method: 'POST',
        body: JSON.stringify({ cloudAgentSessionId: 'agent-existing' }),
        headers: { 'Content-Type': 'application/json' },
      }),
      env
    );

    expect(response.status).toBe(503);
    expect(validateUtsWriteAdmissionMock).toHaveBeenCalledWith({
      env,
      bearer: 'uts-bearer',
      cloudAgentSessionId: 'agent-existing',
      requiresBalance: true,
      modelId: undefined,
      organizationId: 'org-current',
    });
    await expect(response.json()).resolves.toMatchObject({
      error: {
        message: 'Cloud Agent write admission is unavailable',
        data: { clientError: { retryable: true } },
      },
    });
  });

  it('deduplicates session access checks for the same session and case-normalized organization in a batch', async () => {
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/send,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-shared', kilocodeOrganizationId: 'ORG-A' },
      1: { cloudAgentSessionId: 'agent-shared', kilocodeOrganizationId: 'org-a' },
    });

    expect(response.status).toBe(200);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledTimes(1);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith({
      env,
      kiloUserId: 'user-123',
      cloudAgentSessionId: 'agent-shared',
      expectedOrganizationId: 'ORG-A',
    });
    expect(calls).toEqual(['send', 'send']);
  });

  it('keeps distinct session access scopes separate for the same session in a batch', async () => {
    const { app } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/send,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-shared', kilocodeOrganizationId: 'org-a' },
      1: { cloudAgentSessionId: 'agent-shared' },
    });

    expect(response.status).toBe(200);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledTimes(2);
  });

  it('rejects an empty session id in a batch without issuing session access queries', async () => {
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/send,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-valid' },
      1: { cloudAgentSessionId: '' },
    });

    expect(response.status).toBe(400);
    expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
    expect(resolveCurrentSessionsAccessMock).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('batches distinct sessions per organization scope and keeps single-session scopes separate', async () => {
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/send,send,send,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-shared', kilocodeOrganizationId: 'ORG-A' },
      1: { cloudAgentSessionId: 'agent-shared', kilocodeOrganizationId: 'org-a' },
      2: { cloudAgentSessionId: 'agent-other', kilocodeOrganizationId: 'org-a' },
      3: { cloudAgentSessionId: 'agent-shared' },
    });

    expect(response.status).toBe(200);
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledTimes(1);
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledWith({
      env,
      kiloUserId: 'user-123',
      cloudAgentSessionIds: ['agent-shared', 'agent-other'],
      expectedOrganizationId: 'ORG-A',
    });
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledTimes(1);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith({
      env,
      kiloUserId: 'user-123',
      cloudAgentSessionId: 'agent-shared',
      expectedOrganizationId: undefined,
    });
    expect(calls).toEqual(['send', 'send', 'send', 'send']);
  });

  it('chunks batched session access lookups into bounded pages', async () => {
    const sessionIds = Array.from(
      { length: MAX_SESSION_ACCESS_PAGE_SIZE + 1 },
      (_, index) => `agent-${index}`
    );
    const { app, calls } = createTrpcApp();
    const procedurePath = Array.from({ length: sessionIds.length }, () => 'send').join(',');
    const body = Object.fromEntries(
      sessionIds.map((cloudAgentSessionId, index) => [index, { cloudAgentSessionId }])
    );

    const response = await postTrpcApp(app, `/trpc/${procedurePath}?batch=1`, body);

    expect(response.status).toBe(200);
    expect(calls).toHaveLength(sessionIds.length);
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledTimes(2);
    expect(resolveCurrentSessionsAccessMock).toHaveBeenNthCalledWith(1, {
      env,
      kiloUserId: 'user-123',
      cloudAgentSessionIds: sessionIds.slice(0, MAX_SESSION_ACCESS_PAGE_SIZE),
      expectedOrganizationId: undefined,
    });
    expect(resolveCurrentSessionsAccessMock).toHaveBeenNthCalledWith(2, {
      env,
      kiloUserId: 'user-123',
      cloudAgentSessionIds: sessionIds.slice(MAX_SESSION_ACCESS_PAGE_SIZE),
      expectedOrganizationId: undefined,
    });
  });

  it('maps sessions omitted from a batched access resolution to a 403', async () => {
    resolveCurrentSessionsAccessMock.mockResolvedValue(new Map());
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/send,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-missing' },
      1: { cloudAgentSessionId: 'agent-forbidden' },
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: 'Session access denied' },
    });
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledTimes(1);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('maps a transient batched access failure to a 503', async () => {
    resolveCurrentSessionsAccessMock.mockRejectedValue(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session access is temporarily unavailable',
      })
    );
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/send,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-first' },
      1: { cloudAgentSessionId: 'agent-second' },
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: 'Session access is temporarily unavailable' },
    });
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledTimes(1);
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('starts call 5 before an earlier slow call finishes without a wave barrier', async () => {
    const started: string[] = [];
    const pending = new Map<
      string,
      (value: { kiloSessionId: string; organizationId: string }) => void
    >();
    let active = 0;
    let maxActive = 0;
    requireCurrentSessionAccessMock.mockImplementation(
      ({ cloudAgentSessionId }: { cloudAgentSessionId: string }) => {
        started.push(cloudAgentSessionId);
        active += 1;
        maxActive = Math.max(maxActive, active);
        return new Promise(resolve => {
          pending.set(cloudAgentSessionId, value => {
            active -= 1;
            resolve(value);
          });
        });
      }
    );
    const { app, calls } = createTrpcApp();
    const responsePromise = postTrpcApp(app, '/trpc/send,send,send,send,send,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-0', kilocodeOrganizationId: 'org-0' },
      1: { cloudAgentSessionId: 'agent-1', kilocodeOrganizationId: 'org-1' },
      2: { cloudAgentSessionId: 'agent-2', kilocodeOrganizationId: 'org-2' },
      3: { cloudAgentSessionId: 'agent-3', kilocodeOrganizationId: 'org-3' },
      4: { cloudAgentSessionId: 'agent-4', kilocodeOrganizationId: 'org-4' },
      5: { cloudAgentSessionId: 'agent-5', kilocodeOrganizationId: 'org-5' },
    });

    const waitFor = async (condition: () => boolean) => {
      for (let attempt = 0; attempt < 100 && !condition(); attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      expect(condition()).toBe(true);
    };
    const resolveSession = (sessionId: string) => {
      pending.get(sessionId)!({
        kiloSessionId: 'ses_12345678901234567890123456',
        organizationId: 'org-current',
      });
    };

    await waitFor(() => started.length === 4);
    expect(started).toEqual(['agent-0', 'agent-1', 'agent-2', 'agent-3']);

    resolveSession('agent-1');
    await waitFor(() => started.includes('agent-4'));
    expect(started).toHaveLength(5);
    expect(started).toContain('agent-4');

    resolveSession('agent-4');
    await waitFor(() => started.includes('agent-5'));
    expect(maxActive).toBe(4);

    resolveSession('agent-0');
    resolveSession('agent-2');
    resolveSession('agent-3');
    resolveSession('agent-5');

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(maxActive).toBe(4);
    expect(started).toHaveLength(6);
    expect(calls).toEqual(['send', 'send', 'send', 'send', 'send', 'send']);
  });

  it('stops launching calls after a failure and reports the earliest failure in request order', async () => {
    const started: string[] = [];
    const pending = new Map<
      string,
      (value: { kiloSessionId: string; organizationId: string }) => void
    >();
    vi.mocked(validateBalanceOnly).mockImplementation(async (_token, orgId) => {
      if (orgId === 'org-0') {
        return { success: false, status: 402, message: 'First failure in request order' };
      }
      if (orgId === 'org-3') {
        return { success: false, status: 404, message: 'Later failure in request order' };
      }
      return { success: true };
    });
    requireCurrentSessionAccessMock.mockImplementation(
      ({ cloudAgentSessionId }: { cloudAgentSessionId: string }) => {
        started.push(cloudAgentSessionId);
        return new Promise(resolve => {
          pending.set(cloudAgentSessionId, resolve);
        });
      }
    );
    const { app, calls } = createTrpcApp();
    const responsePromise = postTrpcApp(app, '/trpc/send,send,send,send,send,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-0', kilocodeOrganizationId: 'org-0' },
      1: { cloudAgentSessionId: 'agent-1', kilocodeOrganizationId: 'org-1' },
      2: { cloudAgentSessionId: 'agent-2', kilocodeOrganizationId: 'org-2' },
      3: { cloudAgentSessionId: 'agent-3', kilocodeOrganizationId: 'org-3' },
      4: { cloudAgentSessionId: 'agent-4', kilocodeOrganizationId: 'org-4' },
      5: { cloudAgentSessionId: 'agent-5', kilocodeOrganizationId: 'org-5' },
    });

    const waitFor = async (condition: () => boolean) => {
      for (let attempt = 0; attempt < 100 && !condition(); attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      expect(condition()).toBe(true);
    };
    const resolveSession = (sessionId: string, organizationId: string) => {
      pending.get(sessionId)!({
        kiloSessionId: 'ses_12345678901234567890123456',
        organizationId,
      });
    };

    await waitFor(() => started.length === 4);
    resolveSession('agent-3', 'org-3');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(started).toEqual(['agent-0', 'agent-1', 'agent-2', 'agent-3']);

    resolveSession('agent-0', 'org-0');
    resolveSession('agent-1', 'org-1');
    resolveSession('agent-2', 'org-2');

    const response = await responsePromise;
    expect(response.status).toBe(402);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: 'First failure in request order' },
    });
    expect(started).toEqual(['agent-0', 'agent-1', 'agent-2', 'agent-3']);
    expect(calls).toEqual([]);
  });

  it('propagates all batch-validated session access records to downstream handlers', async () => {
    resolveCurrentSessionsAccessMock.mockImplementation(
      async ({ cloudAgentSessionIds }: { cloudAgentSessionIds: readonly string[] }) =>
        new Map(
          cloudAgentSessionIds.map(sessionId => [
            sessionId,
            {
              kiloSessionId: 'ses_12345678901234567890123456',
              organizationId: null,
            },
          ])
        )
    );
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/send,send,reuseAccess,reuseAccess?batch=1', {
      0: { cloudAgentSessionId: 'agent-first' },
      1: { cloudAgentSessionId: 'agent-second' },
      2: { cloudAgentSessionId: 'agent-first' },
      3: { cloudAgentSessionId: 'agent-second' },
    });

    expect(response.status).toBe(200);
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledTimes(1);
    expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
    expect(calls).toEqual(['send', 'send', 'reuseAccess', 'reuseAccess']);
    const body = (await response.json()) as Array<{ result: { data: unknown } }>;
    expect(body[2]?.result.data).toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
    });
    expect(body[3]?.result.data).toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
    });
  });

  it('starts sibling session-scoped calls concurrently in a batch', async () => {
    const started: string[] = [];
    let secondStartedBeforeFirstResolved = false;
    requireCurrentSessionAccessMock.mockImplementation(async ({ cloudAgentSessionId }) => {
      started.push(cloudAgentSessionId);
      if (cloudAgentSessionId === 'agent-first') {
        await new Promise(resolve => setTimeout(resolve, 0));
        secondStartedBeforeFirstResolved = started.includes('agent-second');
      }
      return {
        kiloSessionId: 'ses_12345678901234567890123456',
        organizationId: cloudAgentSessionId === 'agent-first' ? 'org-first' : 'org-second',
      };
    });
    const { app, calls } = createTrpcApp();

    const response = await postTrpcApp(app, '/trpc/send,send?batch=1', {
      0: { cloudAgentSessionId: 'agent-first', kilocodeOrganizationId: 'org-first' },
      1: { cloudAgentSessionId: 'agent-second', kilocodeOrganizationId: 'org-second' },
    });

    expect(response.status).toBe(200);
    expect(secondStartedBeforeFirstResolved).toBe(true);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', 'org-first', env, undefined);
    expect(validateBalanceOnly).toHaveBeenCalledWith('token-123', 'org-second', env, undefined);
    expect(calls).toEqual(['send', 'send']);
  });

  it('returns the session access failure over a concurrent parent token failure', async () => {
    requireCurrentSessionAccessMock.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
    });
    const getToken = vi.fn(async () => {
      throw new Error('Cloud Agent parent authority denied');
    });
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

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: 'Session access denied' },
    });
    expect(validateBalanceOnly).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});
