import { Hono } from 'hono';
import type { Context } from 'hono';
import { trpcServer } from '@hono/trpc-server';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
import type { HonoContext } from '../../hono-context.js';
import type { Env } from '../../types.js';

const { sessionAccess, validateKiloTokenMock, pageStub, logger, admitsSso } = vi.hoisted(() => ({
  sessionAccess: vi.fn(),
  validateKiloTokenMock: vi.fn(),
  pageStub: vi.fn(),
  admitsSso: vi.fn(),
  logger: {
    setTags: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    withFields: vi.fn(),
  },
}));
logger.withFields.mockReturnValue(logger);
vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredential: admitsSso,
}));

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
const subject = 'history-owner';
const otherSubject = 'history-other';
const sessionId = 'workspace_77777777-7777-4777-8777-777777777777';
const otherSessionId = 'workspace_88888888-8888-4888-8888-888888888888';
const rootKiloSessionId = 'ses_12345678901234567890123456';
const page = { items: [], nextCursor: null };

type SessionRow = { kiloUserId: string; kiloSessionId: string; organizationId: string | null };
const sessions = new Map<string, SessionRow>();

async function mintScoped(scope = 'cloud-agent-next:session-history.hydrate') {
  return (await fixture).mint({
    aud: 'cloud-agent-next',
    scope,
    sub: subject,
    client_id: 'kilo-web',
  });
}

function request(
  token: string,
  input: object,
  headers: Record<string, string> = {},
  procedure = 'getSessionMessagesPage'
) {
  const url = new URL(`https://worker.test/trpc/${procedure}`);
  url.searchParams.set('input', JSON.stringify(input));
  return new Request(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}`, ...headers },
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
        userId: c.get('userId'),
        authToken: c.get('authToken'),
        legacyTokenOrganizationId: c.get('legacyTokenOrganizationId'),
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
    ENVIRONMENT: 'development',
    UTS_FEED: feed,
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
    SANDBOX_SESSION: {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn(() => ({ getSessionMessagesPage: pageStub, getSessionToolPartDetail: pageStub })),
    },
    ...overrides,
  } as unknown as Env;
}

beforeEach(() => {
  vi.clearAllMocks();
  logger.withFields.mockReturnValue(logger);
  validateKiloTokenMock.mockResolvedValue({ success: false, error: 'Invalid token' });
  admitsSso.mockReset().mockResolvedValue(true);
  sessions.clear();
  sessions.set(sessionId, {
    kiloUserId: subject,
    kiloSessionId: rootKiloSessionId,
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
  pageStub.mockResolvedValue(page);
});

// The session's history page is the call that may import stored history, so each refusal must
// stop before it.
describe('scoped personal history hydration over the real Worker HTTP route', () => {
  it('reads the owning personal session bound to its current root', async () => {
    const res = await (await app()).fetch(request(await mintScoped(), { sessionId }), await env());
    expect(res.status).toBe(200);
    expect(sessionAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        kiloUserId: subject,
        cloudAgentSessionId: sessionId,
        expectedOrganizationId: null,
      })
    );
    expect(pageStub).toHaveBeenCalledTimes(1);
    expect(pageStub).toHaveBeenCalledWith(
      expect.objectContaining({ expectedRootKiloSessionId: rootKiloSessionId })
    );
    expect(validateKiloTokenMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      'an organization-bound session',
      () => {
        sessions.set(sessionId, {
          kiloUserId: subject,
          kiloSessionId: rootKiloSessionId,
          organizationId: '11111111-1111-4111-8111-111111111111',
        });
        return { sessionId };
      },
    ],
    ['another owner’s session', () => ({ sessionId: otherSessionId })],
    [
      'an input naming an organization',
      () => ({
        sessionId,
        organizationId: '11111111-1111-4111-8111-111111111111',
      }),
    ],
  ])('refuses %s before any hydration', async (_name, input) => {
    const res = await (await app()).fetch(request(await mintScoped(), input()), await env());
    expect(res.status).toBe(403);
    expect(pageStub).not.toHaveBeenCalled();
    expect(validateKiloTokenMock).not.toHaveBeenCalled();
  });

  it.each(['cloud-agent-next:sessions.read', 'cloud-agent-next:message-result.read'])(
    'does not admit %s on this procedure',
    async scope => {
      const res = await (
        await app()
      ).fetch(request(await mintScoped(scope), { sessionId }), await env());
      expect(res.status).toBe(403);
      expect(sessionAccess).not.toHaveBeenCalled();
      expect(pageStub).not.toHaveBeenCalled();
    }
  );

  it('refuses a descendant session id: the scoped read is root-only', async () => {
    const res = await (
      await app()
    ).fetch(
      request(await mintScoped(), { sessionId, kiloSessionId: 'ses_32345678901234567890123456' }),
      await env()
    );
    expect(res.status).toBe(403);
    expect(pageStub).not.toHaveBeenCalled();
  });
});

describe('legacy bearers bound to an organization', () => {
  const tokenOrg = '33333333-3333-4333-8333-333333333333';
  const detail = { sessionId, messageId: 'msg_1', partId: 'prt_1' };
  beforeEach(() => {
    validateKiloTokenMock.mockResolvedValue({
      success: true,
      userId: subject,
      token: 'legacy',
      organizationId: tokenOrg,
    });
  });

  it.each([
    ['history page', 'getSessionMessagesPage', { sessionId }],
    ['tool detail', 'getSessionToolPartDetail', detail],
  ])('cannot import the %s of a personal session', async (_kind, procedure, input) => {
    const res = await (await app()).fetch(request('legacy', input, {}, procedure), await env());
    expect(res.status).toBe(403);
    expect(pageStub).not.toHaveBeenCalled();
  });

  it('cannot name another organization, and reads a session of its own', async () => {
    const otherOrg = { sessionId, organizationId: '44444444-4444-4444-8444-444444444444' };
    const named = await (await app()).fetch(request('legacy', otherOrg), await env());
    expect(named.status).toBe(403);
    sessions.set(sessionId, {
      kiloUserId: subject,
      kiloSessionId: rootKiloSessionId,
      organizationId: tokenOrg,
    });
    const own = await (await app()).fetch(request('legacy', { sessionId }), await env());
    expect(own.status).toBe(200);
    expect(sessionAccess).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedOrganizationId: tokenOrg })
    );
    expect(pageStub).toHaveBeenCalledTimes(1);
  });

  it('refuses the organization live SSO policy does not admit before hydration', async () => {
    admitsSso.mockResolvedValue(false);
    sessions.set(sessionId, {
      kiloUserId: subject,
      kiloSessionId: rootKiloSessionId,
      organizationId: tokenOrg,
    });
    const res = await (await app()).fetch(request('legacy', { sessionId }), await env());
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(pageStub).not.toHaveBeenCalled();
  });
});
