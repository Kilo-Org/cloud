import { trpcServer } from '@hono/trpc-server';
import { PERSONAL_RUNTIME_CONTROL_SCOPES } from '@kilocode/uts-contracts';
import { queryPersonalRuntimeControlAccountAndTarget } from '@kilocode/worker-utils/cloud-agent-session-access';
import { observeUserAuth } from '@kilocode/worker-utils/user-auth-observation';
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
import {
  PERSONAL_RUNTIME_CONTROL_DB_TIMEOUT_MS,
  PERSONAL_RUNTIME_CONTROL_METADATA_TIMEOUT_MS,
  validatePersonalRuntimeControl,
  type PersonalRuntimeControlAuthority,
} from './personal-runtime-control.js';
import type { Env } from './types.js';

const mocks = vi.hoisted(() => ({
  getWorkerDb: vi.fn(),
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: mocks.getWorkerDb,
}));
vi.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryPersonalRuntimeControlAccountAndTarget: vi.fn(),
}));
vi.mock('@kilocode/worker-utils/user-auth-observation', () => ({ observeUserAuth: vi.fn() }));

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
  const getContinuationPreflight = vi.fn(async () => ({
    metadata: await getMetadata(),
    runtimeAuthorization: await getRuntimeAuthorizationStatus(),
  }));
  const control = {
    getMetadata,
    cancelQueuedMessage,
    stop,
    answer,
    admitAnswerContinuation,
    getRuntimeAuthorizationStatus,
    getContinuationPreflight,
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
  const call = async (
    token: string,
    {
      path = '/trpc/cancelQueuedMessage',
      method = 'POST',
      body = { sessionId, messageId } as Record<string, unknown>,
      headers = {},
      signal = undefined as AbortSignal | undefined,
    } = {}
  ) =>
    await app.request(
      path,
      {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...headers,
        },
        ...(method === 'POST' && { body: JSON.stringify(body) }),
        ...(signal !== undefined && { signal }),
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
    getContinuationPreflight,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getWorkerDb.mockReset().mockReturnValue({});
  vi.mocked(queryPersonalRuntimeControlAccountAndTarget).mockResolvedValue({
    account: { blocked: false },
    target,
  });
});

it('cancels the queued message on the canonical runtime without supplying a legacy credential', async () => {
  const { call, cancelQueuedMessage, legacyContext, legacySecret } = fixture();
  const response = await call(await mint());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ result: { data: { dropped: true } } });
  expect(queryPersonalRuntimeControlAccountAndTarget).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    owner,
    sessionId
  );
  expect(cancelQueuedMessage).toHaveBeenCalledExactlyOnceWith(messageId);
  expect(legacyContext).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(legacySecret).not.toHaveBeenCalled();
});

it('cancels on an owned standalone root but refuses a foreign standalone owner', async () => {
  const { call, cancelQueuedMessage, getMetadata } = fixture(null);
  vi.mocked(queryPersonalRuntimeControlAccountAndTarget).mockImplementation(async (_, userId) => ({
    account: { blocked: false },
    target: userId === owner ? { kiloSessionId: target.kiloSessionId, worktreeId: null } : null,
  }));
  expect((await call(await mint({ sub: 'other-owner' }))).status).toBe(403);
  expect(cancelQueuedMessage).not.toHaveBeenCalled();
  expect((await call(await mint())).status).toBe(200);
  expect(getMetadata).toHaveBeenCalledOnce();
  expect(cancelQueuedMessage).toHaveBeenCalledExactlyOnceWith(messageId);
});

it.each([
  ['missing', { account: null, target }],
  ['blocked', { account: { blocked: true }, target }],
] as const)(
  'refuses a %s account without observing auth or running the handler',
  async (_, lookup) => {
    const { call, cancelQueuedMessage, getMetadata } = fixture();
    vi.mocked(queryPersonalRuntimeControlAccountAndTarget).mockResolvedValueOnce(lookup);
    const response = await call(await mint());
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { message: 'Invalid or expired token' },
    });
    expect(observeUserAuth).not.toHaveBeenCalled();
    expect(getMetadata).not.toHaveBeenCalled();
    expect(cancelQueuedMessage).not.toHaveBeenCalled();
  }
);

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
  expect(queryPersonalRuntimeControlAccountAndTarget).not.toHaveBeenCalled();
  expect(getMetadata).not.toHaveBeenCalled();
  expect(cancelQueuedMessage).not.toHaveBeenCalled();
  expect(legacySecret).not.toHaveBeenCalled();
  expect(observeUserAuth).not.toHaveBeenCalled();
});

it('refuses different target, supplied tenant, foreign canonical owner, and stale runtime linkage without a mutation', async () => {
  const { call, cancelQueuedMessage } = fixture();
  const token = await mint();
  expect((await call(token, { body: { sessionId: otherSessionId, messageId } })).status).toBe(403);
  expect(
    (await call(token, { body: { sessionId, messageId, organizationId: 'foreign-tenant' } })).status
  ).toBe(403);
  vi.mocked(queryPersonalRuntimeControlAccountAndTarget).mockResolvedValueOnce({
    account: { blocked: false },
    target: null,
  });
  expect((await call(await mint({ sub: 'other-owner' }))).status).toBe(403);
  vi.mocked(queryPersonalRuntimeControlAccountAndTarget).mockResolvedValueOnce({
    account: { blocked: false },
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

function runtimeControlEnv(
  getMetadata: ReturnType<typeof vi.fn>,
  get: (
    id: unknown,
    options?: { retry?: { timeoutMs?: number; maxRetries?: number } }
  ) => { getMetadata: ReturnType<typeof vi.fn> } = () => ({ getMetadata })
) {
  return {
    ENVIRONMENT: 'development',
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
    SANDBOX_SESSION: { idFromName: (name: string) => name, get },
  } as unknown as Env;
}

const authority: PersonalRuntimeControlAuthority = {
  operation: 'cancelQueuedMessage',
  userId: owner,
  cloudSession: sessionId,
  bearer: 'token',
  target,
};

it('surfaces metadata lookup failure for an admitted target', async () => {
  const metadataError = new Error('metadata lookup failed');
  const getMetadata = vi.fn().mockRejectedValueOnce(metadataError);
  await expect(
    validatePersonalRuntimeControl(
      runtimeControlEnv(getMetadata),
      authority,
      'cancelQueuedMessage',
      { sessionId }
    )
  ).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    cause: metadataError,
  });
});

it('reuses the admitted target and refuses a null target without fetching metadata', async () => {
  const getMetadata = vi.fn().mockResolvedValue(metadata());
  await expect(
    validatePersonalRuntimeControl(
      runtimeControlEnv(getMetadata),
      authority,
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

  const refusedMetadata = vi.fn();
  await expect(
    validatePersonalRuntimeControl(
      runtimeControlEnv(refusedMetadata),
      { ...authority, target: null },
      'cancelQueuedMessage',
      { sessionId }
    )
  ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Runtime control access denied' });
  expect(refusedMetadata).not.toHaveBeenCalled();
});

async function outcomeWithin<T>(promise: Promise<T>, timeoutMs = 500) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        value => ({ status: 'fulfilled' as const, value }),
        error => ({ status: 'rejected' as const, error })
      ),
      new Promise<{ status: 'pending' }>(resolve => {
        timer = setTimeout(() => resolve({ status: 'pending' }), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitForMockCall(mock: { mock: { calls: unknown[] } }) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (mock.mock.calls.length > 0) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  throw new Error('expected mock to be called');
}

async function realMacrotask() {
  await new Promise<void>(resolve => setImmediate(resolve));
}

function trackUnhandledRejections() {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => {
    seen.push(reason);
  };
  process.on('unhandledRejection', listener);
  return {
    seen,
    dispose: () => process.off('unhandledRejection', listener),
  };
}

it('times out a non-settling metadata lookup and bounds the DO retry budget', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const unhandled = trackUnhandledRejections();
  try {
    const late = Promise.withResolvers<never>();
    const getMetadata = vi.fn(() => late.promise);
    const get = vi.fn(
      (_id: unknown, _options?: { retry?: { timeoutMs?: number; maxRetries?: number } }) => ({
        getMetadata,
      })
    );
    const pending = validatePersonalRuntimeControl(
      runtimeControlEnv(getMetadata, get),
      authority,
      'cancelQueuedMessage',
      { sessionId }
    );
    let state: 'pending' | 'fulfilled' | 'rejected' = 'pending';
    const settled = pending.then(
      () => {
        state = 'fulfilled';
      },
      () => {
        state = 'rejected';
      }
    );
    expect(getMetadata).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledWith(expect.any(String), {
      retry: { timeoutMs: PERSONAL_RUNTIME_CONTROL_METADATA_TIMEOUT_MS },
    });
    await vi.advanceTimersByTimeAsync(PERSONAL_RUNTIME_CONTROL_METADATA_TIMEOUT_MS);
    await settled;
    await realMacrotask();
    expect(state).toBe('rejected');
    await expect(pending).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session access is temporarily unavailable',
      cause: expect.objectContaining({ name: 'TimeoutError' }),
    });
    late.reject(new Error('late metadata rejection'));
    await realMacrotask();
    expect(unhandled.seen).toEqual([]);
  } finally {
    unhandled.dispose();
    vi.useRealTimers();
  }
});

it('aborts an in-flight metadata lookup and suppresses its late rejection', async () => {
  const unhandled = trackUnhandledRejections();
  try {
    const controller = new AbortController();
    const reason = new Error('client aborted');
    const late = Promise.withResolvers<never>();
    const getMetadata = vi.fn(() => late.promise);
    const pending = validatePersonalRuntimeControl(
      runtimeControlEnv(getMetadata),
      authority,
      'cancelQueuedMessage',
      { sessionId },
      controller.signal
    );
    expect(getMetadata).toHaveBeenCalledOnce();
    controller.abort(reason);
    const outcome = await outcomeWithin(pending);
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') {
      expect(outcome.error).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session access is temporarily unavailable',
        cause: reason,
      });
    }
    late.reject(new Error('late metadata rejection'));
    await realMacrotask();
    expect(unhandled.seen).toEqual([]);
  } finally {
    unhandled.dispose();
  }
});

it('refuses an already-aborted metadata lookup without calling the Durable Object', async () => {
  const controller = new AbortController();
  const reason = new Error('already aborted');
  controller.abort(reason);
  const getMetadata = vi.fn().mockResolvedValue(metadata());
  await expect(
    validatePersonalRuntimeControl(
      runtimeControlEnv(getMetadata),
      authority,
      'cancelQueuedMessage',
      { sessionId },
      controller.signal
    )
  ).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Session access is temporarily unavailable',
    cause: reason,
  });
  expect(getMetadata).not.toHaveBeenCalled();
});

it.each(['cancelQueuedMessage', 'answerPermission'] as const)(
  'propagates request abort to %s metadata validation',
  async operation => {
    const { call, getMetadata } = fixture();
    getMetadata.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const pending = call(await mint({ scope: PERSONAL_RUNTIME_CONTROL_SCOPES[operation] }), {
      path: `/trpc/${operation}`,
      body:
        operation === 'cancelQueuedMessage'
          ? { sessionId, messageId }
          : { sessionId, permissionId: 'permission', response: 'once' },
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(getMetadata).toHaveBeenCalledOnce());
    controller.abort(new Error('request aborted'));
    const outcome = await outcomeWithin(pending);
    expect(outcome.status).toBe('fulfilled');
    if (outcome.status === 'fulfilled') {
      expect(outcome.value.status).toBe(503);
      await expect(outcome.value.json()).resolves.toMatchObject({
        error: {
          message: 'Session access is temporarily unavailable',
          data: { code: 'SERVICE_UNAVAILABLE' },
        },
      });
    }
  }
);

it('times out a non-settling database admission lookup with HTTP 503', async () => {
  const token = await mint();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const unhandled = trackUnhandledRejections();
  try {
    const late = Promise.withResolvers<never>();
    vi.mocked(queryPersonalRuntimeControlAccountAndTarget).mockReturnValue(late.promise);
    const { call } = fixture();
    const pending = call(token);
    await waitForMockCall(vi.mocked(queryPersonalRuntimeControlAccountAndTarget));
    expect(mocks.getWorkerDb).toHaveBeenCalledWith('postgres://fixture', {
      connectionTimeoutMillis: 2_000,
      query_timeout: 2_000,
    });
    await vi.advanceTimersByTimeAsync(PERSONAL_RUNTIME_CONTROL_DB_TIMEOUT_MS);
    let state: 'pending' | 'fulfilled' | 'rejected' = 'pending';
    let response: Response | undefined;
    void pending.then(
      value => {
        state = 'fulfilled';
        response = value;
      },
      () => {
        state = 'rejected';
      }
    );
    await realMacrotask();
    expect(state).toBe('fulfilled');
    expect(response?.status).toBe(503);
    await expect(response!.json()).resolves.toMatchObject({
      error: { message: 'Authentication is temporarily unavailable' },
    });
    late.reject(new Error('late database rejection'));
    await realMacrotask();
    expect(unhandled.seen).toEqual([]);
  } finally {
    unhandled.dispose();
    vi.useRealTimers();
  }
});

it('propagates request abort to a stalled database admission lookup', async () => {
  const unhandled = trackUnhandledRejections();
  try {
    const late = Promise.withResolvers<never>();
    vi.mocked(queryPersonalRuntimeControlAccountAndTarget).mockReturnValue(late.promise);
    const { call } = fixture();
    const token = await mint();
    const controller = new AbortController();
    const pending = call(token, { signal: controller.signal });
    await waitForMockCall(vi.mocked(queryPersonalRuntimeControlAccountAndTarget));
    controller.abort(new Error('request aborted'));
    const outcome = await outcomeWithin(pending);
    expect(outcome.status).toBe('fulfilled');
    if (outcome.status === 'fulfilled') {
      expect(outcome.value.status).toBe(503);
      await expect(outcome.value.json()).resolves.toMatchObject({
        error: { message: 'Authentication is temporarily unavailable' },
      });
    }
    late.reject(new Error('late database rejection'));
    await realMacrotask();
    expect(unhandled.seen).toEqual([]);
  } finally {
    unhandled.dispose();
  }
});

it('does not create a database pool when the request is already aborted', async () => {
  const controller = new AbortController();
  controller.abort(new Error('already aborted'));
  const { call } = fixture();
  const pending = call(await mint(), { signal: controller.signal });
  const outcome = await outcomeWithin(pending);
  expect(outcome.status).toBe('fulfilled');
  if (outcome.status === 'fulfilled') {
    expect(outcome.value.status).toBe(503);
    await expect(outcome.value.json()).resolves.toMatchObject({
      error: { message: 'Authentication is temporarily unavailable' },
    });
  }
  expect(mocks.getWorkerDb).not.toHaveBeenCalled();
  expect(queryPersonalRuntimeControlAccountAndTarget).not.toHaveBeenCalled();
});
