import { Hono } from 'hono';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { trpcServer } from '@hono/trpc-server';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
import type { HonoContext } from '../../hono-context.js';
import type { Env } from '../../types.js';
import { createTrpcContext } from '../../trpc-context.js';

const { sessionAccess, validateKiloTokenMock, pageStub, logger, admitsOrganizationCredential } =
  vi.hoisted(() => ({
    sessionAccess: vi.fn(),
    validateKiloTokenMock: vi.fn(),
    pageStub: vi.fn(),
    admitsOrganizationCredential: vi.fn(),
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
vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredential: admitsOrganizationCredential,
}));
vi.mock('../../logger.js', () => ({
  logger,
  withLogTags: async (_tags: unknown, fn: () => Promise<unknown>) => fn(),
  WithLogTags:
    () =>
    (_target: unknown, _key: string, descriptor: PropertyDescriptor): PropertyDescriptor =>
      descriptor,
}));

const { authMiddleware, clearScopedAdmissionCaches } = await import('../../middleware/auth.js');
const { appRouter } = await import('../../router.js');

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
      createContext: createTrpcContext,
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
  clearScopedAdmissionCaches();
  vi.clearAllMocks();
  logger.withFields.mockReturnValue(logger);
  admitsOrganizationCredential.mockReset().mockResolvedValue(true);
  validateKiloTokenMock.mockResolvedValue({ success: false, error: 'Invalid token' });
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

describe('scoped organization history hydration over the real Worker HTTP route', () => {
  const organization = '11111111-1111-4111-8111-111111111111';
  const otherOrganization = '22222222-2222-4222-8222-222222222222';

  async function mintOrg(org: string | null = organization) {
    return (await fixture).mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:org-session-history.hydrate',
      sub: subject,
      client_id: 'kilo-web',
      ...(org === null ? {} : { org }),
    });
  }

  function storeOrganizationSession(org: string | null = organization, owner = subject) {
    sessions.set(sessionId, {
      kiloUserId: owner,
      kiloSessionId: rootKiloSessionId,
      organizationId: org,
    });
  }

  it('reads an organization-owned session when credential and request organizations agree', async () => {
    storeOrganizationSession();
    const requestOrg = organization.toUpperCase();
    const res = await (
      await app()
    ).fetch(
      request(
        await mintOrg(),
        { sessionId, organizationId: requestOrg },
        { 'x-kilocode-organizationid': requestOrg }
      ),
      await env()
    );
    expect(res.status).toBe(200);
    expect(sessionAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        kiloUserId: subject,
        cloudAgentSessionId: sessionId,
        expectedOrganizationId: organization,
      })
    );
    expect(pageStub).toHaveBeenCalledTimes(1);
    expect(pageStub).toHaveBeenCalledWith(
      expect.objectContaining({ expectedRootKiloSessionId: rootKiloSessionId })
    );
    expect(validateKiloTokenMock).not.toHaveBeenCalled();
  });

  it('refuses an organization session unless the request names the credential organization', async () => {
    storeOrganizationSession();
    const token = await mintOrg();
    const missing = await (await app()).fetch(request(token, { sessionId }), await env());
    expect(missing.status).toBe(403);
    const mismatchedInput = await (
      await app()
    ).fetch(request(token, { sessionId, organizationId: otherOrganization }), await env());
    expect(mismatchedInput.status).toBe(403);
    const mismatchedHeader = await (
      await app()
    ).fetch(
      request(
        token,
        { sessionId, organizationId: organization },
        { 'x-kilocode-organizationid': otherOrganization }
      ),
      await env()
    );
    expect(mismatchedHeader.status).toBe(403);
    expect(pageStub).not.toHaveBeenCalled();
  });

  it('derives the tenant from stored session ownership', async () => {
    storeOrganizationSession(otherOrganization);
    const foreignOrgSession = await (
      await app()
    ).fetch(request(await mintOrg(), { sessionId, organizationId: organization }), await env());
    expect(foreignOrgSession.status).toBe(403);
    sessions.set(sessionId, {
      kiloUserId: otherSubject,
      kiloSessionId: rootKiloSessionId,
      organizationId: organization,
    });
    const foreignOwner = await (
      await app()
    ).fetch(request(await mintOrg(), { sessionId, organizationId: organization }), await env());
    expect(foreignOwner.status).toBe(403);
    expect(pageStub).not.toHaveBeenCalled();
  });

  it('refuses a personal session on the organization route', async () => {
    sessions.set(sessionId, {
      kiloUserId: subject,
      kiloSessionId: rootKiloSessionId,
      organizationId: null,
    });
    const res = await (
      await app()
    ).fetch(request(await mintOrg(), { sessionId, organizationId: organization }), await env());
    expect(res.status).toBe(403);
    expect(pageStub).not.toHaveBeenCalled();
  });

  it('refuses a member without live organization access', async () => {
    storeOrganizationSession();
    sessionAccess.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' })
    );
    const res = await (
      await app()
    ).fetch(request(await mintOrg(), { sessionId, organizationId: organization }), await env());
    expect(res.status).toBe(403);
    expect(pageStub).not.toHaveBeenCalled();
  });

  it('refuses an organization that its live SSO policy does not admit', async () => {
    storeOrganizationSession();
    admitsOrganizationCredential.mockResolvedValueOnce(false);
    const res = await (
      await app()
    ).fetch(request(await mintOrg(), { sessionId, organizationId: organization }), await env());
    expect(res.status).toBe(403);
    expect(pageStub).not.toHaveBeenCalled();
  });

  it.each([
    ['organization credential on the personal route', () => mintOrg()],
    ['organization credential without its organization', () => mintOrg(null)],
  ])('refuses %s', async (_name, token) => {
    storeOrganizationSession();
    const res = await (await app()).fetch(request(await token(), { sessionId }), await env());
    expect(res.status).toBe(403);
    expect(pageStub).not.toHaveBeenCalled();
  });

  it.each([
    ['an input naming an organization', { sessionId, organizationId: organization }, {}],
    [
      'only a request organization header',
      { sessionId },
      { 'x-kilocode-organizationid': organization },
    ],
  ])(
    'refuses a personal credential with %s on the organization route',
    async (_name, input, headers) => {
      storeOrganizationSession();
      const res = await (
        await app()
      ).fetch(request(await mintScoped(), input, headers), await env());
      expect(res.status).toBe(403);
      expect(pageStub).not.toHaveBeenCalled();
    }
  );
});

describe('mobile tool detail hydration', () => {
  const org = '11111111-1111-4111-8111-111111111111';
  const foreign = '22222222-2222-4222-8222-222222222222';
  const detail = { sessionId, messageId: 'msg_1', partId: 'prt_1', callId: 'call_1' };
  const path = 'getSessionToolPartDetail';

  async function read(organizationId?: string, input: object = {}, scope?: string) {
    const bearer = await (
      await fixture
    ).mint({
      aud: 'kilo-api',
      client_id: 'kilo-mobile',
      sub: subject,
      org: organizationId,
      scope:
        scope ??
        (organizationId
          ? KILO_API_UTS_SCOPES.cloudAgentOrgSessionHistoryHydrate
          : KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate),
    });
    return (await app()).fetch(request(bearer, { ...detail, ...input }, {}, path), await env());
  }

  it.each([undefined, org])(
    'returns the stored part for its owner in tenant %s',
    async organizationId => {
      sessions.set(sessionId, {
        kiloUserId: subject,
        kiloSessionId: rootKiloSessionId,
        organizationId: organizationId ?? null,
      });
      const data = {
        kind: 'found',
        source: { version: 'v1' },
        revision: 1,
        part: { output: 'complete' },
      };
      pageStub.mockResolvedValueOnce(data);
      const response = await read(organizationId, { organizationId });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ result: { data } });
      expect(pageStub).toHaveBeenCalledWith({
        expectedRootKiloSessionId: rootKiloSessionId,
        messageId: detail.messageId,
        partId: detail.partId,
        callId: detail.callId,
        kiloSessionId: undefined,
      });
      expect(validateKiloTokenMock).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['another owner', undefined, { sessionId: otherSessionId }, null],
    ['an organization session with a personal token', undefined, {}, org],
    ['an organization input with a personal token', undefined, { organizationId: org }, org],
    ['a personal descendant', undefined, { kiloSessionId: 'ses_32345678901234567890123456' }, null],
    ['missing organization input', org, {}, org],
    ['mismatched organization input', org, { organizationId: foreign }, org],
    ['a different stored tenant', org, { organizationId: org }, foreign],
    ['a personal session with an organization token', org, { organizationId: org }, null],
  ] as const)('rejects %s before reading the part', async (_label, tokenOrg, input, storedOrg) => {
    sessions.set(sessionId, {
      kiloUserId: subject,
      kiloSessionId: rootKiloSessionId,
      organizationId: storedOrg,
    });
    expect((await read(tokenOrg, input)).status).toBe(403);
    expect(pageStub).not.toHaveBeenCalled();
  });

  it('refuses anonymous and passive reads before looking up the session', async () => {
    const anonymous = new Request(`https://worker.test/trpc/${path}`);
    expect((await (await app()).fetch(anonymous, await env())).status).toBe(401);
    expect((await read(undefined, {}, KILO_API_UTS_SCOPES.cloudAgentSessionsRead)).status).toBe(
      403
    );
    expect(sessionAccess).not.toHaveBeenCalled();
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
});
