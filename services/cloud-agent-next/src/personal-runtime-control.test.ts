import { trpcServer } from '@hono/trpc-server';
import { PERSONAL_RUNTIME_CONTROL_SCOPES } from '@kilocode/uts-contracts';
import { getWorkerDb } from '@kilocode/db/client';
import type * as DbClientModule from '@kilocode/db/client';
import {
  queryPersonalRuntimeControlAdmission,
  queryPersonalRuntimeControlTarget,
} from '@kilocode/worker-utils/cloud-agent-session-access';
import {
  createUtsFixture,
  FIXTURE_REVOKED_SESSION,
  type FixtureClaims,
} from '@kilocode/worker-uts-auth/testing';
import { Hono } from 'hono';
import { beforeEach, expect, it, vi } from 'vitest';
import type { HonoContext } from './hono-context.js';
import { authMiddleware } from './middleware/auth.js';
import { balanceMiddleware } from './middleware/balance.js';
import { createTrpcContext } from './trpc-context.js';
import { CurrentSessionMetadataSchema } from './persistence/session-metadata.js';
import { router } from './router/auth.js';
import { createSessionManagementHandlers } from './router/handlers/session-management.js';
import { createSessionQuestionHandlers } from './router/handlers/session-questions.js';
import { validatePersonalRuntimeControl } from './personal-runtime-control.js';
import type { Env } from './types.js';

vi.mock('@kilocode/db/client', async importOriginal => ({
  ...(await importOriginal<typeof DbClientModule>()),
  getWorkerDb: vi.fn(() => ({})),
}));
vi.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryPersonalRuntimeControlAdmission: vi.fn(),
  queryPersonalRuntimeControlTarget: vi.fn(),
}));

const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const otherSessionId = 'workspace_22222222-2222-4222-8222-222222222222';
const messageId = 'msg_000000000001AbCdEfGhIjKlMn';
const owner = 'test-owner';
const target = {
  kiloSessionId: 'ses_12345678901234567890123456',
  worktreeId: 'worktree_33333333-3333-4333-8333-333333333333',
};
const signed = await createUtsFixture();
const scope = PERSONAL_RUNTIME_CONTROL_SCOPES.cancelQueuedMessage;
const mint = (claims: Partial<FixtureClaims> = {}) => {
  const iat = Math.floor(Date.now() / 1000);
  return signed.mint({
    aud: 'cloud-agent-next',
    scope,
    client_id: 'kilo-web',
    sub: owner,
    amr: ['passkey'],
    cloud_session: sessionId,
    iat,
    exp: iat + 60,
    ...claims,
  });
};

function fixture(worktreeId: string | null = target.worktreeId) {
  const getMetadata = vi.fn().mockResolvedValue(
    CurrentSessionMetadataSchema.parse({
      lifecycle: { version: 1, timestamp: 1 },
      metadataSchemaVersion: 2,
      identity: { userId: owner, sessionId },
      auth: { kiloSessionId: target.kiloSessionId },
      workspace: {
        ...(worktreeId === null ? {} : { worktreeId }),
        sandboxProvider: 'cloudflare-containers',
        sandboxId: 'ses-0123456789abcdef',
      },
    })
  );
  const cancelQueuedMessage = vi.fn().mockResolvedValue({ dropped: true });
  const stop = vi.fn().mockResolvedValue({ interrupted: true });
  const answer = vi.fn().mockResolvedValue('sent');
  const admitAnswerContinuation = vi.fn();
  const legacySecret = vi.fn();
  const legacyContext = vi.fn();
  const getRuntimeAuthorizationStatus = vi.fn().mockResolvedValue({ state: 'legacy' });
  const control = {
    getMetadata,
    cancelQueuedMessage,
    stop,
    answer,
    admitAnswerContinuation,
    getRuntimeAuthorizationStatus,
  };
  const app = new Hono<HonoContext>();
  app.use('/trpc/*', authMiddleware, balanceMiddleware);
  app.use(
    '/trpc/*',
    trpcServer({
      endpoint: '/trpc',
      router: router({ ...createSessionManagementHandlers(), ...createSessionQuestionHandlers() }),
      createContext: (opts, c) => {
        const ctx = createTrpcContext(opts, c);
        legacyContext(ctx.authToken);
        return ctx;
      },
    })
  );
  const call = (
    token: string,
    {
      path = '/trpc/cancelQueuedMessage',
      method = 'POST',
      body = { sessionId, messageId } as Record<string, unknown>,
      headers = {},
    } = {}
  ) =>
    app.request(
      path,
      {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...headers,
        },
        ...(method === 'POST' && { body: JSON.stringify(body) }),
      },
      {
        ENVIRONMENT: 'development',
        UTS_FEED: signed.feed,
        NEXTAUTH_SECRET: { get: legacySecret },
        KILOCODE_BACKEND_BASE_URL: 'http://127.0.0.1:3000',
        HYPERDRIVE: { connectionString: 'postgres://fixture' },
        SANDBOX_SESSION: { idFromName: (name: string) => name, get: () => control },
      } as unknown as Env,
      {
        waitUntil: promise => {
          void promise;
        },
        passThroughOnException() {},
        props: {},
      }
    );
  return {
    call,
    cancelQueuedMessage,
    getMetadata,
    legacyContext,
    legacySecret,
    stop,
    answer,
    admitAnswerContinuation,
    getRuntimeAuthorizationStatus,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getWorkerDb).mockReturnValue({} as never);
  vi.mocked(queryPersonalRuntimeControlAdmission).mockResolvedValue({
    accountBlocked: false,
    target,
  });
  vi.mocked(queryPersonalRuntimeControlTarget).mockResolvedValue(target);
});

it('cancels the queued message on the canonical runtime without supplying a legacy credential', async () => {
  const { call, cancelQueuedMessage, legacyContext, legacySecret } = fixture();
  const response = await call(await mint());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ result: { data: { dropped: true } } });
  expect(getWorkerDb).toHaveBeenCalledExactlyOnceWith('postgres://fixture', {
    connectionTimeoutMillis: 2_000,
    query_timeout: 2_000,
  });
  expect(queryPersonalRuntimeControlAdmission).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    owner,
    sessionId
  );
  expect(queryPersonalRuntimeControlTarget).not.toHaveBeenCalled();
  expect(cancelQueuedMessage).toHaveBeenCalledExactlyOnceWith(messageId);
  expect(legacyContext).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(legacySecret).not.toHaveBeenCalled();
});

it('cancels on an owned standalone root but refuses a foreign standalone owner', async () => {
  const { call, cancelQueuedMessage, getMetadata } = fixture(null);
  vi.mocked(queryPersonalRuntimeControlAdmission).mockImplementation(async (_, userId) => ({
    accountBlocked: false,
    target: userId === owner ? { kiloSessionId: target.kiloSessionId, worktreeId: null } : null,
  }));
  expect((await call(await mint({ sub: 'other-owner' }))).status).toBe(403);
  expect(getMetadata).not.toHaveBeenCalled();
  expect(cancelQueuedMessage).not.toHaveBeenCalled();
  expect((await call(await mint())).status).toBe(200);
  expect(getMetadata).toHaveBeenCalledOnce();
  expect(cancelQueuedMessage).toHaveBeenCalledExactlyOnceWith(messageId);
});

it.each([
  ['interruptSession', {}, undefined],
  [
    'answerQuestion',
    { questionId: 'question', answers: [['yes']] },
    { action: 'answer', questionId: 'question', answers: [['yes']] },
  ],
  ['rejectQuestion', { questionId: 'question' }, { action: 'reject', questionId: 'question' }],
  [
    'answerPermission',
    { permissionId: 'permission', response: 'once' },
    { action: 'permission', permissionId: 'permission', response: 'once' },
  ],
] as const)('uses the exact signed scope to run %s', async (operation, input, reply) => {
  const { call, stop, answer, legacyContext } = fixture();
  const response = await call(await mint({ scope: PERSONAL_RUNTIME_CONTROL_SCOPES[operation] }), {
    path: `/trpc/${operation}`,
    body: { sessionId, ...input },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ result: { data: { success: true } } });
  expect(legacyContext).toHaveBeenCalledExactlyOnceWith(undefined);
  if (reply === undefined) {
    expect(stop).toHaveBeenCalledExactlyOnceWith();
    expect(answer).not.toHaveBeenCalled();
  } else {
    expect(answer).toHaveBeenCalledExactlyOnceWith({ sessionId, reply });
    expect(stop).not.toHaveBeenCalled();
  }
});

it('uses only scoped continuation admission and leaves the pending interaction when funding is refused', async () => {
  const { call, answer, admitAnswerContinuation } = fixture();
  const operation = 'answerQuestion';
  const token = await mint({ scope: PERSONAL_RUNTIME_CONTROL_SCOPES[operation] });
  answer.mockResolvedValueOnce({
    result: 'continuation',
    intent: { turn: { type: 'prompt', prompt: 'yes' } },
  });
  const fetchBalance = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 402 }));
  try {
    const response = await call(token, {
      path: `/trpc/${operation}`,
      body: { sessionId, questionId: 'question', answers: [['yes']] },
    });
    expect(response.status).toBe(402);
    expect(fetchBalance).toHaveBeenCalledOnce();
    const [url, init] = fetchBalance.mock.calls[0];
    expect(url).toEqual(new URL('http://127.0.0.1:3000/api/cloud-agent-next/balance'));
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect(new Headers(init?.headers).get('authorization') === `Bearer ${token}`).toBe(true);
    expect(init?.body).toBe(JSON.stringify({ operation, sessionId }));
    expect(admitAnswerContinuation).not.toHaveBeenCalled();
  } finally {
    fetchBalance.mockRestore();
  }
});

it('refuses a redirected balance read instead of following it', async () => {
  const { call, answer, admitAnswerContinuation } = fixture();
  const operation = 'answerQuestion';
  const token = await mint({ scope: PERSONAL_RUNTIME_CONTROL_SCOPES[operation] });
  answer.mockResolvedValueOnce({
    result: 'continuation',
    intent: { turn: { type: 'prompt', prompt: 'yes' } },
  });
  const fetchBalance = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/' } })
    );
  try {
    const response = await call(token, {
      path: `/trpc/${operation}`,
      body: { sessionId, questionId: 'question', answers: [['yes']] },
    });
    expect(response.status).toBe(503);
    expect(fetchBalance).toHaveBeenCalledOnce();
    const [, init] = fetchBalance.mock.calls[0];
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect(admitAnswerContinuation).not.toHaveBeenCalled();
  } finally {
    fetchBalance.mockRestore();
  }
});

it('admits a funded settled reply after the scoped balance and model checks', async () => {
  const { call, answer, admitAnswerContinuation, legacyContext } = fixture();
  const operation = 'answerQuestion';
  const bearer = await mint({ scope: PERSONAL_RUNTIME_CONTROL_SCOPES[operation] });
  const intent = {
    turn: { type: 'prompt', prompt: 'yes' },
    agent: { mode: 'code', model: 'test/model' },
  };
  answer.mockResolvedValueOnce({ result: 'continuation', intent });
  admitAnswerContinuation.mockResolvedValueOnce('sent');
  const fetchBalance = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ valid: true }));
  try {
    const response = await call(bearer, {
      path: `/trpc/${operation}`,
      body: { sessionId, questionId: 'question', answers: [['yes']] },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: { data: { success: true } } });
    expect(fetchBalance).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:3000/api/openrouter/models/validate',
      expect.objectContaining({ body: JSON.stringify({ modelId: 'test/model' }) })
    );
    expect(admitAnswerContinuation).toHaveBeenCalledExactlyOnceWith({
      sessionId,
      reply: { action: 'answer', questionId: 'question', answers: [['yes']] },
      intent,
    });
    expect(legacyContext).toHaveBeenCalledExactlyOnceWith(undefined);
  } finally {
    fetchBalance.mockRestore();
  }
});

it.each([
  ['expired', 401, 'UNAUTHORIZED'],
  ['revoked', 403, 'FORBIDDEN'],
] as const)('does not continue a settled reply with %s authority', async (state, status, code) => {
  const { call, answer, admitAnswerContinuation, getRuntimeAuthorizationStatus, legacySecret } =
    fixture();
  const operation = 'answerQuestion';
  const bearer = await mint({ scope: PERSONAL_RUNTIME_CONTROL_SCOPES[operation] });
  answer.mockResolvedValueOnce({
    result: 'continuation',
    intent: {
      turn: { type: 'prompt', prompt: 'yes' },
      agent: { mode: 'code', model: 'test/model' },
    },
  });
  getRuntimeAuthorizationStatus.mockResolvedValueOnce({ state, id: 'expired-runtime' });
  const fetchBalance = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  try {
    const response = await call(bearer, {
      path: `/trpc/${operation}`,
      body: { sessionId, questionId: 'question', answers: [['yes']] },
    });
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({
      error: {
        message:
          state === 'expired'
            ? 'Runtime access expired. Your reply was not sent.'
            : 'Runtime authorization denied',
        data: { code },
      },
    });
    expect(fetchBalance).toHaveBeenCalledOnce();
    expect(legacySecret).not.toHaveBeenCalled();
    expect(admitAnswerContinuation).not.toHaveBeenCalled();
  } finally {
    fetchBalance.mockRestore();
  }
});

it('does not reach the runtime for wrong credentials, wrong method or a mixed batch', async () => {
  const { call, cancelQueuedMessage, getMetadata, legacySecret } = fixture();
  const token = await mint();
  for (const [signedToken, options] of [
    [token, { method: 'GET' }],
    [token, { path: '/trpc/cancelQueuedMessage,answerQuestion?batch=1' }],
    [token, { headers: { 'x-kilocode-organizationid': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } }],
    [await mint({ org: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }), {}],
    [await mint({ scope: PERSONAL_RUNTIME_CONTROL_SCOPES.answerQuestion }), {}],
    [await mint({ scope: 'cloud-agent-next:sessions.read' }), {}],
    [await mint({ sid: FIXTURE_REVOKED_SESSION }), {}],
    [await mint({ amr: ['legacy_session', 'sso'] }), {}],
    [await mint({ amr: ['legacy_session'] }), {}],
    [await mint({ client_id: 'kilo-cli' }), {}],
  ] as const) {
    expect([401, 403]).toContain((await call(signedToken, options)).status);
  }
  expect(getWorkerDb).not.toHaveBeenCalled();
  expect(queryPersonalRuntimeControlAdmission).not.toHaveBeenCalled();
  expect(queryPersonalRuntimeControlTarget).not.toHaveBeenCalled();
  expect(getMetadata).not.toHaveBeenCalled();
  expect(cancelQueuedMessage).not.toHaveBeenCalled();
  expect(legacySecret).not.toHaveBeenCalled();
});

it.each([
  ['missing', { accountBlocked: true, target: null }],
  ['blocked', { accountBlocked: true, target: null }],
] as const)('refuses a %s account with 401 without a fallback target lookup', async (_, result) => {
  const { call, cancelQueuedMessage, getMetadata } = fixture();
  vi.mocked(queryPersonalRuntimeControlAdmission).mockResolvedValueOnce(result);
  const response = await call(await mint());
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ error: { message: 'Invalid or expired token' } });
  expect(getWorkerDb).toHaveBeenCalledExactlyOnceWith('postgres://fixture', {
    connectionTimeoutMillis: 2_000,
    query_timeout: 2_000,
  });
  expect(queryPersonalRuntimeControlTarget).not.toHaveBeenCalled();
  expect(getMetadata).not.toHaveBeenCalled();
  expect(cancelQueuedMessage).not.toHaveBeenCalled();
});

it('refuses different target, supplied tenant, foreign canonical owner, and stale runtime linkage without a mutation', async () => {
  const { call, cancelQueuedMessage } = fixture();
  const token = await mint();
  expect((await call(token, { body: { sessionId: otherSessionId, messageId } })).status).toBe(403);
  expect(
    (await call(token, { body: { sessionId, messageId, organizationId: 'foreign-tenant' } })).status
  ).toBe(403);
  vi.mocked(queryPersonalRuntimeControlAdmission).mockResolvedValueOnce({
    accountBlocked: false,
    target: null,
  });
  expect((await call(await mint({ sub: 'other-owner' }))).status).toBe(403);
  vi.mocked(queryPersonalRuntimeControlAdmission).mockResolvedValueOnce({
    accountBlocked: false,
    target: { ...target, kiloSessionId: 'stale-link' },
  });
  expect((await call(token)).status).toBe(403);
  expect(cancelQueuedMessage).not.toHaveBeenCalled();
});

function metadata(overrides: Record<string, unknown> = {}) {
  return CurrentSessionMetadataSchema.parse({
    lifecycle: { version: 1, timestamp: 1 },
    metadataSchemaVersion: 2,
    identity: { userId: owner, sessionId },
    auth: { kiloSessionId: target.kiloSessionId },
    workspace: {
      worktreeId: target.worktreeId,
      sandboxProvider: 'cloudflare-containers',
      sandboxId: 'ses-0123456789abcdef',
    },
    ...overrides,
  });
}

function runtimeControlEnv(getMetadata: ReturnType<typeof vi.fn>) {
  return {
    ENVIRONMENT: 'development',
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
    SANDBOX_SESSION: { idFromName: (name: string) => name, get: () => ({ getMetadata }) },
  } as unknown as Env;
}

const authority = {
  operation: 'cancelQueuedMessage',
  userId: owner,
  cloudSession: sessionId,
  bearer: 'token',
} as const;

it('starts the canonical target and metadata lookups concurrently', async () => {
  const getMetadata = vi.fn().mockResolvedValue(metadata());
  let resolveTarget!: (value: typeof target | null) => void;
  vi.mocked(queryPersonalRuntimeControlTarget).mockImplementationOnce(
    () => new Promise(resolve => (resolveTarget = resolve))
  );
  const pending = validatePersonalRuntimeControl(
    runtimeControlEnv(getMetadata),
    authority as never,
    'cancelQueuedMessage',
    { sessionId }
  );
  expect(getMetadata).toHaveBeenCalledOnce();
  resolveTarget(target);
  await expect(pending).resolves.toEqual({
    kiloSessionId: target.kiloSessionId,
    organizationId: null,
    kiloUserId: owner,
    cloudAgentSessionId: sessionId,
  });
});

it('preserves target error and refusal precedence while consuming metadata rejections', async () => {
  const queryError = new Error('target lookup failed');
  const metadataError = new Error('metadata lookup failed');
  const query = vi.mocked(queryPersonalRuntimeControlTarget);

  query.mockRejectedValueOnce(queryError);
  let getMetadata = vi.fn().mockRejectedValueOnce(metadataError);
  await expect(
    validatePersonalRuntimeControl(
      runtimeControlEnv(getMetadata),
      authority as never,
      'cancelQueuedMessage',
      { sessionId }
    )
  ).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    cause: queryError,
  });

  query.mockResolvedValueOnce(null);
  getMetadata = vi.fn().mockRejectedValueOnce(metadataError);
  await expect(
    validatePersonalRuntimeControl(
      runtimeControlEnv(getMetadata),
      authority as never,
      'cancelQueuedMessage',
      { sessionId }
    )
  ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Runtime control access denied' });

  query.mockResolvedValueOnce(target);
  getMetadata = vi.fn().mockRejectedValueOnce(metadataError);
  await expect(
    validatePersonalRuntimeControl(
      runtimeControlEnv(getMetadata),
      authority as never,
      'cancelQueuedMessage',
      { sessionId }
    )
  ).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    cause: metadataError,
  });
});

it('reuses an admitted target without opening a database client or querying the target again', async () => {
  const getMetadata = vi.fn().mockResolvedValue(metadata());
  await expect(
    validatePersonalRuntimeControl(
      runtimeControlEnv(getMetadata),
      { ...authority, target },
      'cancelQueuedMessage',
      { sessionId }
    )
  ).resolves.toEqual({
    kiloSessionId: target.kiloSessionId,
    organizationId: null,
    kiloUserId: owner,
    cloudAgentSessionId: sessionId,
  });
  expect(getMetadata).toHaveBeenCalledOnce();
  expect(getWorkerDb).not.toHaveBeenCalled();
  expect(queryPersonalRuntimeControlTarget).not.toHaveBeenCalled();
});

it('refuses an admitted null target without reading session metadata or opening a database client', async () => {
  const getMetadata = vi.fn();
  await expect(
    validatePersonalRuntimeControl(
      runtimeControlEnv(getMetadata),
      { ...authority, target: null },
      'cancelQueuedMessage',
      { sessionId }
    )
  ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Runtime control access denied' });
  expect(getMetadata).not.toHaveBeenCalled();
  expect(getWorkerDb).not.toHaveBeenCalled();
  expect(queryPersonalRuntimeControlTarget).not.toHaveBeenCalled();
});
