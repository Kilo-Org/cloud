import { Hono } from 'hono';
import type { Context } from 'hono';
import { trpcServer } from '@hono/trpc-server';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import type { HonoContext } from '../../hono-context.js';
import type { Env } from '../../types.js';

const { sessionAccess, validateKiloTokenMock, getMessageResultStub, logger } = vi.hoisted(() => ({
  sessionAccess: vi.fn(),
  validateKiloTokenMock: vi.fn(),
  getMessageResultStub: vi.fn(),
  logger: {
    setTags: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    withFields: vi.fn(),
  },
}));
logger.withFields.mockReturnValue(logger);

vi.mock('../../session-access.js', () => ({
  requireCurrentSessionAccess: sessionAccess,
  projectSessionAccessHttpError: vi.fn(),
}));
vi.mock('../../validate-kilo-token.js', () => ({
  validateKiloToken: validateKiloTokenMock,
}));
vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({
  findKiloUserPepper: vi.fn(async () => ({ pepper: null, blocked: false })),
}));
vi.mock('../../logger.js', () => ({
  logger,
  withLogTags: async (_tags: unknown, fn: () => Promise<unknown>) => fn(),
  WithLogTags:
    () =>
    (_target: unknown, _key: string, descriptor: PropertyDescriptor): PropertyDescriptor =>
      descriptor,
}));

const { authMiddleware } = await import('../../middleware/auth.js');
const { appRouter } = await import('../../router.js');
const { requestContext } = await import('../../request-context.js');

const fixture = createUtsFixture();
const subject = 'message-result-owner';
const otherSubject = 'message-result-other';
const sessionId = 'workspace_77777777-7777-4777-8777-777777777777';
const otherSessionId = 'workspace_88888888-8888-4888-8888-888888888888';
const messageId = 'msg_123456789abc123456789ABCDE';
const answer = {
  cloudAgentSessionId: sessionId,
  messageId,
  status: 'completed' as const,
  createdAt: 1,
};

type SessionRow = { kiloUserId: string; kiloSessionId: string; organizationId: string | null };
const sessions = new Map<string, SessionRow>();

async function mintScoped(scope = 'cloud-agent-next:message-result.read') {
  return (await fixture).mint({
    aud: 'cloud-agent-next',
    scope,
    sub: subject,
    client_id: 'kilo-web',
  });
}

function request(token: string, input: object) {
  const url = new URL('https://worker.test/trpc/getMessageResult');
  url.searchParams.set('input', JSON.stringify(input));
  return new Request(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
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
      createContext: (_opts: unknown, c: Context<HonoContext>) => ({
        env: c.env,
        executionCtx: requestContext(c),
        codeReviewBindingAction: c.get('codeReviewBindingAction'),
        userId: c.get('userId'),
        authToken: c.get('authToken'),
        cloudAgentAuthority: c.get('cloudAgentAuthority'),
        utsSessionReaderUserId: c.get('utsSessionReaderUserId'),
        utsSessionReaderOrganizationId: c.get('utsSessionReaderOrganizationId'),
        utsWriteBearer: c.get('utsWriteBearer'),
        utsAdmittedModelId: c.get('utsAdmittedModelId'),
        utsAllocationOffersUserId: c.get('utsAllocationOffersUserId'),
        utsAllocationOffersOrganizationId: c.get('utsAllocationOffersOrganizationId'),
        utsSoleWorktreeDeleteUserId: c.get('utsSoleWorktreeDeleteUserId'),
        botId: c.get('botId'),
        validatedSessionAccess: c.get('validatedSessionAccess'),
        request: c.req.raw,
      }),
    })
  );
  return server;
}

async function env(overrides: Partial<Env> = {}) {
  const feed = (await fixture).feed;
  return {
    USER_BEARER_ACCEPT: 'legacy-and-uts',
    ENVIRONMENT: 'development',
    UTS_FEED: feed,
    UTS_MESSAGE_RESULT_READ_ACCEPT: 'true',
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
    SANDBOX_SESSION: {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn(() => ({ getMessageResult: getMessageResultStub })),
    },
    ...overrides,
  } as unknown as Env;
}

beforeEach(() => {
  vi.clearAllMocks();
  logger.withFields.mockReturnValue(logger);
  validateKiloTokenMock.mockResolvedValue({ success: false, error: 'Invalid token' });
  sessions.clear();
  sessions.set(sessionId, {
    kiloUserId: subject,
    kiloSessionId: 'ses_12345678901234567890123456',
    organizationId: null,
  });
  sessions.set(otherSessionId, {
    kiloUserId: otherSubject,
    kiloSessionId: 'ses_22345678901234567890123456',
    organizationId: null,
  });
  sessionAccess.mockImplementation(
    async (request: {
      kiloUserId: string;
      cloudAgentSessionId: string;
      expectedOrganizationId?: string | null;
    }) => {
      const session = sessions.get(request.cloudAgentSessionId);
      if (!session || session.kiloUserId !== request.kiloUserId) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
      }
      if (
        request.expectedOrganizationId !== undefined &&
        session.organizationId !== request.expectedOrganizationId
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
      }
      return { kiloSessionId: session.kiloSessionId, organizationId: session.organizationId };
    }
  );
  getMessageResultStub.mockResolvedValue({ type: 'found', result: answer });
});

describe('scoped personal message result over the real Worker HTTP route', () => {
  it('does not replay after the HTTP request aborts', async () => {
    const controller = new AbortController();
    getMessageResultStub.mockImplementationOnce(async () => {
      controller.abort();
      throw new Error('Durable Object reset because its code was updated.');
    });
    const req = new Request(
      request(await mintScoped(), { cloudAgentSessionId: sessionId, messageId }),
      {
        signal: controller.signal,
      }
    );
    const res = await (await app()).fetch(req, await env());
    expect(res.status).toBe(503);
    expect(getMessageResultStub).toHaveBeenCalledOnce();
  });

  it('returns a safe 503 when a confirmed transient failure persists', async () => {
    const failure = new Error('internal error; reference = example');
    getMessageResultStub.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    const res = await (
      await app()
    ).fetch(
      request(await mintScoped(), { cloudAgentSessionId: sessionId, messageId }),
      await env()
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      error: {
        message: 'Message result is temporarily unavailable',
        data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 },
      },
    });
    expect(getMessageResultStub).toHaveBeenCalledTimes(2);
  });

  it('reads the owning personal session with a scoped-only context', async () => {
    const res = await (
      await app()
    ).fetch(
      request(await mintScoped(), { cloudAgentSessionId: sessionId, messageId }),
      await env()
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { data: typeof answer } };
    expect(body.result.data).toEqual(answer);
    expect(sessionAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        kiloUserId: subject,
        cloudAgentSessionId: sessionId,
        expectedOrganizationId: null,
      })
    );
    expect(getMessageResultStub).toHaveBeenCalledWith(messageId);
    expect(validateKiloTokenMock).not.toHaveBeenCalled();
  });

  it('refuses an organization-bound session for the same personal credential', async () => {
    sessions.set(sessionId, {
      kiloUserId: subject,
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: '11111111-1111-4111-8111-111111111111',
    });
    const res = await (
      await app()
    ).fetch(
      request(await mintScoped(), { cloudAgentSessionId: sessionId, messageId }),
      await env()
    );
    expect(res.status).toBe(403);
    expect(getMessageResultStub).not.toHaveBeenCalled();
    expect(validateKiloTokenMock).not.toHaveBeenCalled();
  });

  it('refuses another owner’s session for the same personal credential', async () => {
    const res = await (
      await app()
    ).fetch(
      request(await mintScoped(), { cloudAgentSessionId: otherSessionId, messageId }),
      await env()
    );
    expect(res.status).toBe(403);
    expect(getMessageResultStub).not.toHaveBeenCalled();
    expect(validateKiloTokenMock).not.toHaveBeenCalled();
  });

  it('refuses the scoped bearer before the handler when the Worker flag is off', async () => {
    const res = await (
      await app()
    ).fetch(
      request(await mintScoped(), { cloudAgentSessionId: sessionId, messageId }),
      await env({ UTS_MESSAGE_RESULT_READ_ACCEPT: undefined })
    );
    expect(res.status).toBe(401);
    expect(sessionAccess).not.toHaveBeenCalled();
    expect(getMessageResultStub).not.toHaveBeenCalled();
  });

  it('does not admit a different scope on this procedure', async () => {
    const res = await (
      await app()
    ).fetch(
      request(await mintScoped('cloud-agent-next:sessions.read'), {
        cloudAgentSessionId: sessionId,
        messageId,
      }),
      await env()
    );
    expect(res.status).toBe(403);
    expect(sessionAccess).not.toHaveBeenCalled();
    expect(getMessageResultStub).not.toHaveBeenCalled();
  });
});
