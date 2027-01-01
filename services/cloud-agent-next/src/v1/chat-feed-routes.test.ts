import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SANDBOX_V1_SCOPES } from '@kilocode/uts-contracts';
import type { Context } from 'hono';
import type { HonoContext } from '../hono-context.js';
import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import type { V1Auth } from './auth.js';
import {
  chatEventItemSchema,
  chatEventsResponseSchema,
  decodeChatCursor,
  encodeChatCursor,
} from './chat-feed-schemas.js';
import { authenticationUnavailable, notFound, V1Failure } from './errors.js';
import type { V1Handler } from './http.js';
import { FACTORY_WORKFLOW_ROUTES } from './scopes.js';

const stub = {
  pollChatEvents: vi.fn(),
  readTurnDigest: vi.fn(),
  readToolRef: vi.fn(),
};
const requireChat = vi.fn();

vi.mock('./chats.js', () => ({ requireChat: (...args: unknown[]) => requireChat(...args) }));
vi.mock('../sandbox-control/diagnostics.js', () => ({ logControlDiagnostic: vi.fn() }));

const { chatFeedHandlers } = await import('./chat-feed-routes.js');

const ownerAuth = (revalidate: V1Auth['revalidate']): V1Auth => ({
  principal: { userId: 'user-1', orgId: null },
  credential: 'pat',
  scope: SANDBOX_V1_SCOPES.use,
  token: 'worker-internal-bearer',
  previewCredential: { kind: 'pat', patId: 'pat-1', exp: 1 },
  revalidate,
});
const owner = ownerAuth(async () => true);

function workflowAuth(revalidate: V1Auth['revalidate']): V1Auth {
  return {
    principal: { userId: 'user-1', orgId: crypto.randomUUID() },
    credential: 'workflow',
    scope: SANDBOX_V1_SCOPES.use,
    token: 'worker-internal-bearer',
    previewCredential: { kind: 'workflow', exp: 1 },
    factory: {
      grantId: crypto.randomUUID(),
      activationVersion: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      workflowId: crypto.randomUUID(),
      repository: 'acme/web',
    },
    revalidate,
  };
}

type TestContext = Context<HonoContext> & { v1Auth: V1Auth };

function context(
  url: string,
  params: Record<string, string>,
  auth = owner,
  signal?: AbortSignal
): TestContext {
  return {
    env: {},
    v1Auth: auth,
    req: {
      url,
      raw: new Request(url, signal === undefined ? undefined : { signal }),
      param: (name: string) => params[name],
    },
  } as unknown as TestContext;
}

function withAuth(handler: V1Handler): (c: TestContext) => Promise<Response> {
  return c => handler(c, c.v1Auth);
}

async function failure(promise: Promise<Response>): Promise<V1Failure> {
  const error = await promise.catch((caught: unknown) => caught);
  if (!(error instanceof V1Failure)) throw new Error('Expected a V1Failure');
  return error;
}

async function flushMicrotasks(turns = 32): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

function observe<T>(promise: Promise<T>) {
  let settled = false;
  const result = promise.then(
    value => {
      settled = true;
      return { ok: true as const, value };
    },
    error => {
      settled = true;
      return { ok: false as const, error: error as unknown };
    }
  );
  return {
    result,
    get settled() {
      return settled;
    },
  };
}

function expectNoAvailabilityWarning(): void {
  expect(logControlDiagnostic).not.toHaveBeenCalledWith(
    'cloud_agent_sandbox_v1_chat_read_unavailable',
    expect.anything(),
    expect.anything()
  );
}

async function expectAbortedFailure(
  result: Promise<{ ok: true; value: Response } | { ok: false; error: unknown }>
): Promise<void> {
  const outcome = await result;
  if (outcome.ok) throw new Error('Expected the chat feed read to abort');
  if (!(outcome.error instanceof V1Failure)) throw new Error('Expected a V1Failure');
  expect(outcome.error).toMatchObject({
    status: 499,
    code: 'request_aborted',
    options: { retryable: false },
  });
  const response = outcome.error.response();
  expect(response.status).toBe(499);
  await expect(response.json()).resolves.toMatchObject({
    error: {
      kind: 'ClientClosed',
      code: 'request_aborted',
      retryable: false,
    },
  });
}

async function expectDeadlineFailure(
  invoke: () => Promise<Response>,
  deadlineMs: number
): Promise<V1Failure> {
  vi.useFakeTimers();
  const observed = observe(invoke());
  await flushMicrotasks();
  await vi.advanceTimersByTimeAsync(deadlineMs - 1);
  expect(observed.settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await flushMicrotasks();
  expect(observed.settled).toBe(true);
  const outcome = await observed.result;
  if (outcome.ok) throw new Error('Expected a V1Failure');
  if (!(outcome.error instanceof V1Failure)) throw new Error('Expected a V1Failure');
  return outcome.error;
}

beforeEach(() => {
  vi.clearAllMocks();
  requireChat.mockImplementation(async (_env: unknown, _auth: unknown, id: string) => {
    if (id !== 'chat-1') throw notFound('No such chat');
    return { sessionId: 'ses-1', cloudAgentSessionId: 'chat-1', worktreeId: 'w', stub };
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the chat feed cursor', () => {
  it('round-trips and refuses anything else', () => {
    const cursor = { mutationCursor: 42, prunedThrough: 0, epoch: 'epoch-1' };
    expect(decodeChatCursor(encodeChatCursor(cursor))).toEqual(cursor);
    expect(decodeChatCursor('%%')).toBeNull();
    expect(decodeChatCursor(btoa('{"c":-1,"e":"x"}').replace(/=+$/, ''))).toBeNull();
    expect(decodeChatCursor(btoa('{"c":1}').replace(/=+$/, ''))).toBeNull();
  });
});

describe('the chat feed response schema', () => {
  const item = { entityId: null, type: 'kilocode', timestamp: 't', data: null };
  const page = {
    items: [item],
    cursor: 'cursor',
    hasMore: false,
    chatStatus: 'needs_input',
  };

  it('accepts every canonical status and the strict item shape', () => {
    for (const chatStatus of ['idle', 'running', 'needs_input']) {
      expect(chatEventsResponseSchema.parse({ ...page, chatStatus }).chatStatus).toBe(chatStatus);
    }
    expect(chatEventItemSchema.parse(item)).toEqual(item);
  });

  it('rejects an unknown status and incomplete or extra item fields', () => {
    expect(() => chatEventsResponseSchema.parse({ ...page, chatStatus: 'paused' })).toThrow();
    expect(() =>
      chatEventItemSchema.parse({ entityId: null, type: 't', timestamp: 't' })
    ).toThrow();
    expect(() => chatEventItemSchema.parse({ ...item, extra: true })).toThrow();
  });
});

describe('GET /v1/chats/:id/events', () => {
  const events = withAuth(chatFeedHandlers['GET /v1/chats/:id/events']);

  it('refuses a foreign cursor before it reads the chat', async () => {
    const error = await failure(
      events(context('https://x.test/v1/chats/chat-1/events?cursor=abc', { id: 'chat-1' }))
    );
    expect(error.status).toBe(400);
    expect(error.code).toBe('invalid_cursor');
    expect(requireChat).not.toHaveBeenCalled();
  });

  it('returns a page with an opaque cursor and marks only an expired cursor', async () => {
    stub.pollChatEvents.mockResolvedValue({
      type: 'page',
      items: [{ entityId: 'message/msg_1', type: 'kilocode', timestamp: 't', data: {} }],
      cursor: { mutationCursor: 7, prunedThrough: 0, epoch: 'epoch-1' },
      cursorExpired: false,
      hasMore: false,
      chatStatus: 'running',
    });
    const response = await events(
      context('https://x.test/v1/chats/chat-1/events?wait=25&limit=10', { id: 'chat-1' })
    );
    const body = (await response.json()) as Record<string, unknown>;
    expect(stub.pollChatEvents).toHaveBeenCalledWith({ cursor: null, waitMs: 25_000, limit: 10 });
    expect(body).not.toHaveProperty('cursorExpired');
    expect(decodeChatCursor(String(body.cursor))).toEqual({
      mutationCursor: 7,
      prunedThrough: 0,
      epoch: 'epoch-1',
    });
    expect(body).toMatchObject({ hasMore: false, chatStatus: 'running' });
  });

  it('refuses a wait above 25 seconds', async () => {
    const error = await failure(
      events(context('https://x.test/v1/chats/chat-1/events?wait=26', { id: 'chat-1' }))
    );
    expect(error.status).toBe(400);
  });

  it('answers a Session DO failure mid-wait with a retryable 503', async () => {
    stub.pollChatEvents.mockRejectedValue(new Error('Durable Object reset'));
    const error = await failure(
      events(context('https://x.test/v1/chats/chat-1/events', { id: 'chat-1' }))
    );
    expect(error.status).toBe(503);
    expect(error.code).toBe('chat_unavailable');
  });

  it('revalidates a waited owner credential without forcing fresh organization reads', async () => {
    stub.pollChatEvents.mockResolvedValue({
      type: 'page',
      items: [{ entityId: 'message/msg_1', type: 'kilocode', timestamp: 't', data: {} }],
      cursor: { mutationCursor: 7, prunedThrough: 0, epoch: 'epoch-1' },
      cursorExpired: false,
      hasMore: false,
      chatStatus: 'running',
    });
    const revalidate = vi.fn(async () => true);
    const response = await events(
      context(
        'https://x.test/v1/chats/chat-1/events?wait=25',
        { id: 'chat-1' },
        ownerAuth(revalidate)
      )
    );
    expect(response.status).toBe(200);
    expect(revalidate).toHaveBeenCalledWith(undefined, { fresh: false });
  });

  it.each([false, authenticationUnavailable()])(
    'withholds the page when an owner credential is no longer valid after the wait: %s',
    async outcome => {
      const revalidate = vi.fn(async () => {
        if (outcome instanceof V1Failure) throw outcome;
        return outcome;
      });
      stub.pollChatEvents.mockResolvedValue({
        type: 'page',
        items: [{ entityId: 'message/msg_1', type: 'kilocode', timestamp: 't', data: {} }],
        cursor: { mutationCursor: 7, prunedThrough: 0, epoch: 'epoch-1' },
        cursorExpired: false,
        hasMore: false,
        chatStatus: 'running',
      });
      const error = await failure(
        events(
          context(
            'https://x.test/v1/chats/chat-1/events?wait=25',
            { id: 'chat-1' },
            ownerAuth(revalidate)
          )
        )
      );
      expect(error).toMatchObject(
        outcome instanceof V1Failure
          ? { status: 503, code: 'authentication_unavailable' }
          : { status: 401, code: 'unauthorized' }
      );
    }
  );

  it('returns only the unauthorized envelope when workflow access is lost during the wait', async () => {
    const waiting = Promise.withResolvers<void>();
    const page = Promise.withResolvers<object>();
    stub.pollChatEvents.mockImplementationOnce(() => {
      waiting.resolve();
      return page.promise;
    });
    const revalidate = vi.fn(async () => false);
    const response = failure(
      events(
        context(
          'https://x.test/v1/chats/chat-1/events?wait=25',
          { id: 'chat-1' },
          workflowAuth(revalidate)
        )
      )
    );
    await waiting.promise;
    expect(revalidate).not.toHaveBeenCalled();
    page.resolve({
      type: 'page',
      items: [{ entityId: 'message/msg_1', type: 'kilocode', timestamp: 't', data: {} }],
      cursor: { mutationCursor: 7, prunedThrough: 0, epoch: 'epoch-1' },
      cursorExpired: false,
      hasMore: false,
      chatStatus: 'running',
    });
    const refused = (await response).response();
    expect(revalidate).toHaveBeenCalledOnce();
    expect(revalidate).toHaveBeenCalledWith();
    expect(refused.status).toBe(401);
    await expect(refused.json()).resolves.toEqual({
      error: {
        kind: 'Unauthorized',
        code: 'unauthorized',
        message: 'Workflow access expired',
        retryable: false,
        details: null,
      },
    });
  });
});

describe('GET /v1/chats/:id/tools/:ref', () => {
  const tools = withAuth(chatFeedHandlers['GET /v1/chats/:id/tools/:ref']);

  it('does not opt into Factory workflow authentication', () => {
    expect(FACTORY_WORKFLOW_ROUTES.has('GET /v1/chats/:id/tools/:ref')).toBe(false);
  });

  it('refuses another owner or tenant chat before it reads', async () => {
    const error = await failure(
      tools(context('https://x.test/v1/chats/chat-2/tools/ref', { id: 'chat-2', ref: 'ref' }))
    );
    expect(error.status).toBe(404);
    expect(stub.readToolRef).not.toHaveBeenCalled();
  });

  it('uses the verified auth supplied by the caller', async () => {
    const auth = workflowAuth(async () => true);
    stub.readToolRef.mockResolvedValue({ kind: 'not_found' });
    await failure(
      tools(context('https://x.test/v1/chats/chat-1/tools/ref', { id: 'chat-1', ref: 'ref' }, auth))
    );
    expect(requireChat).toHaveBeenCalledWith(expect.anything(), auth, 'chat-1');
  });

  it('returns the output with truncation metadata', async () => {
    stub.readToolRef.mockResolvedValue({
      kind: 'found',
      name: 'bash',
      status: 'running',
      content: '',
      truncated: false,
      totalBytes: 0,
      unavailableReason: 'running',
    });
    const response = await tools(
      context('https://x.test/v1/chats/chat-1/tools/ref', { id: 'chat-1', ref: 'ref' })
    );
    await expect(response.json()).resolves.toEqual({
      content: '',
      truncated: false,
      totalBytes: 0,
      unavailableReason: 'running',
    });
  });

  it('answers an unknown ref with 404', async () => {
    stub.readToolRef.mockResolvedValue({ kind: 'not_found' });
    const error = await failure(
      tools(context('https://x.test/v1/chats/chat-1/tools/ref', { id: 'chat-1', ref: 'ref' }))
    );
    expect(error.status).toBe(404);
  });
});

describe('GET /v1/chats/:id/turns/:messageId/digest', () => {
  const digest = withAuth(chatFeedHandlers['GET /v1/chats/:id/turns/:messageId/digest']);

  it.each([false, authenticationUnavailable()])(
    'fails closed when the workflow cannot be revalidated: %s',
    async outcome => {
      const revalidate = vi.fn(async () => {
        if (outcome instanceof V1Failure) throw outcome;
        return outcome;
      });
      stub.readTurnDigest.mockResolvedValue({ type: 'found', text: 'user: hi', truncated: false });
      const error = await failure(
        digest(
          context(
            'https://x.test/v1/chats/chat-1/turns/msg_1/digest',
            { id: 'chat-1', messageId: 'msg_1' },
            workflowAuth(revalidate)
          )
        )
      );
      expect(revalidate).toHaveBeenCalledOnce();
      expect(error).toMatchObject(
        outcome instanceof V1Failure
          ? { status: 503, code: 'authentication_unavailable' }
          : { status: 401, code: 'unauthorized' }
      );
    }
  );

  it('bounds max and passes it to the Session DO', async () => {
    stub.readTurnDigest.mockResolvedValue({ type: 'found', text: 'user: hi', truncated: false });
    const response = await digest(
      context('https://x.test/v1/chats/chat-1/turns/msg_1/digest?max=1000', {
        id: 'chat-1',
        messageId: 'msg_1',
      })
    );
    expect(stub.readTurnDigest).toHaveBeenCalledWith({ messageId: 'msg_1', max: 1000 });
    await expect(response.json()).resolves.toEqual({
      messageId: 'msg_1',
      text: 'user: hi',
      truncated: false,
    });
    const error = await failure(
      digest(
        context('https://x.test/v1/chats/chat-1/turns/msg_1/digest?max=999', {
          id: 'chat-1',
          messageId: 'msg_1',
        })
      )
    );
    expect(error.status).toBe(400);
  });
});

describe('chat feed resilience', () => {
  const events = withAuth(chatFeedHandlers['GET /v1/chats/:id/events']);
  const tools = withAuth(chatFeedHandlers['GET /v1/chats/:id/tools/:ref']);
  const digest = withAuth(chatFeedHandlers['GET /v1/chats/:id/turns/:messageId/digest']);
  const stalled = () => new Promise<never>(() => {});
  const stalledRoutes = [
    {
      name: 'events long-poll',
      route: 'GET /v1/chats/:id/events',
      deadlineMs: 30_000,
      stall: () => stub.pollChatEvents.mockImplementation(stalled),
      wasRead: () => stub.pollChatEvents.mock.calls.length,
      invoke: (signal?: AbortSignal) =>
        events(
          context('https://x.test/v1/chats/chat-1/events?wait=25', { id: 'chat-1' }, owner, signal)
        ),
    },
    {
      name: 'turn digest',
      route: 'GET /v1/chats/:id/turns/:messageId/digest',
      deadlineMs: 5_000,
      stall: () => stub.readTurnDigest.mockImplementation(stalled),
      wasRead: () => stub.readTurnDigest.mock.calls.length,
      invoke: (signal?: AbortSignal) =>
        digest(
          context(
            'https://x.test/v1/chats/chat-1/turns/msg_1/digest',
            { id: 'chat-1', messageId: 'msg_1' },
            owner,
            signal
          )
        ),
    },
    {
      name: 'tool output',
      route: 'GET /v1/chats/:id/tools/:ref',
      deadlineMs: 5_000,
      stall: () => stub.readToolRef.mockImplementation(stalled),
      wasRead: () => stub.readToolRef.mock.calls.length,
      invoke: (signal?: AbortSignal) =>
        tools(
          context(
            'https://x.test/v1/chats/chat-1/tools/ref',
            { id: 'chat-1', ref: 'ref' },
            owner,
            signal
          )
        ),
    },
  ];

  it.each(stalledRoutes)(
    '$name abandons a stalled Session DO RPC at its Worker-side deadline',
    async route => {
      route.stall();
      const error = await expectDeadlineFailure(() => route.invoke(), route.deadlineMs);

      expect(error.status).toBe(503);
      expect(error.code).toBe('chat_unavailable');
      expect(error.options).toMatchObject({ retryable: true, retryAfterSeconds: 1 });
      expect(route.wasRead()).toBe(1);
      expect(logControlDiagnostic).toHaveBeenCalledWith(
        'cloud_agent_sandbox_v1_chat_read_unavailable',
        { route: route.route, error: 'TimeoutError' },
        'warn'
      );
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it.each(stalledRoutes)(
    '$name rejects a pre-aborted request before starting the Session DO RPC',
    async route => {
      vi.useFakeTimers();
      route.stall();
      const controller = new AbortController();
      controller.abort();

      const observed = observe(route.invoke(controller.signal));
      await flushMicrotasks();
      expect(observed.settled).toBe(true);
      expect(route.wasRead()).toBe(0);
      await expectAbortedFailure(observed.result);
      expect(vi.getTimerCount()).toBe(0);
      expectNoAvailabilityWarning();
    }
  );

  it.each(stalledRoutes)(
    '$name rejects a mid-flight request abort and releases its deadline timer',
    async route => {
      vi.useFakeTimers();
      route.stall();
      const controller = new AbortController();
      const observed = observe(route.invoke(controller.signal));

      await flushMicrotasks();
      expect(route.wasRead()).toBe(1);
      expect(observed.settled).toBe(false);

      controller.abort();
      await flushMicrotasks();
      expect(observed.settled).toBe(true);
      await expectAbortedFailure(observed.result);
      expect(vi.getTimerCount()).toBe(0);
      expectNoAvailabilityWarning();
    }
  );
});
