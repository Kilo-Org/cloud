import { trpcServer } from '@hono/trpc-server';
import { PERSONAL_RUNTIME_CONTROL_SCOPES } from '@kilocode/uts-contracts';
import { queryPersonalRuntimeControlTarget } from '@kilocode/worker-utils/cloud-agent-session-access';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { createUtsFixture, FIXTURE_REVOKED_SESSION, type FixtureClaims } from '@kilocode/worker-uts-auth/testing';
import { Hono } from 'hono';
import { beforeEach, expect, it, vi } from 'vitest';
import type { HonoContext } from './hono-context.js';
import { authMiddleware } from './middleware/auth.js';
import { balanceMiddleware } from './middleware/balance.js';
import { router } from './router/auth.js';
import { createSessionManagementHandlers } from './router/handlers/session-management.js';
import type { Env } from './types.js';

vi.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({ queryPersonalRuntimeControlTarget: vi.fn() }));
vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({ findKiloUserPepper: vi.fn() }));

const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const otherSessionId = 'workspace_22222222-2222-4222-8222-222222222222';
const messageId = 'msg_000000000001AbCdEfGhIjKlMn';
const owner = 'test-owner';
const target = { kiloSessionId: 'ses_12345678901234567890123456', worktreeId: 'worktree_33333333-3333-4333-8333-333333333333' };
const signed = await createUtsFixture();
const scope = PERSONAL_RUNTIME_CONTROL_SCOPES.cancelQueuedMessage;
const mint = (claims: Partial<FixtureClaims> = {}) => {
  const iat = Math.floor(Date.now() / 1000);
  return signed.mint({ aud: 'cloud-agent-next', scope, client_id: 'kilo-web', sub: owner, amr: ['passkey'], cloud_session: sessionId, iat, exp: iat + 60, ...claims });
};

function fixture() {
  const getMetadata = vi.fn().mockResolvedValue({
    lifecycle: { version: 1, timestamp: 1 },
    metadataSchemaVersion: 2,
    identity: { userId: owner, sessionId },
    auth: { kiloSessionId: target.kiloSessionId },
    workspace: { worktreeId: target.worktreeId },
  });
  const cancelQueuedMessage = vi.fn().mockResolvedValue({ dropped: true });
  const legacySecret = vi.fn();
  const legacyContext = vi.fn();
  const control = { getMetadata, cancelQueuedMessage };
  const app = new Hono<HonoContext>();
  app.use('/trpc/*', authMiddleware, balanceMiddleware);
  app.use('/trpc/*', trpcServer({
    endpoint: '/trpc',
    router: router({ cancelQueuedMessage: createSessionManagementHandlers().cancelQueuedMessage }),
    createContext: (_, c) => {
      const authToken = c.get('authToken');
      legacyContext(authToken);
      return { env: c.env, userId: c.get('userId'), authToken, personalRuntimeControl: c.get('personalRuntimeControl'), request: c.req.raw };
    },
  }));
  const call = (token: string, {
    path = '/trpc/cancelQueuedMessage', method = 'POST', enabled = true,
    body = { sessionId, messageId } as Record<string, unknown>,
    headers = {},
  } = {}) => app.request(path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
    ...(method === 'POST' && { body: JSON.stringify(body) }),
  }, {
    ENVIRONMENT: 'development', USER_BEARER_ACCEPT: 'legacy-and-uts',
    UTS_PERSONAL_RUNTIME_CONTROL_ACCEPT: enabled ? 'true' : undefined,
    UTS_FEED: signed.feed, NEXTAUTH_SECRET: { get: legacySecret },
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
    SANDBOX_SESSION: { idFromName: (name: string) => name, get: () => control },
  } as unknown as Env, { waitUntil: promise => { void promise; }, passThroughOnException() {}, props: {} });
  return { call, cancelQueuedMessage, getMetadata, legacyContext, legacySecret };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
  vi.mocked(queryPersonalRuntimeControlTarget).mockResolvedValue(target);
});

it('cancels the queued message on the canonical runtime without supplying a legacy credential', async () => {
  const { call, cancelQueuedMessage, legacyContext, legacySecret } = fixture();
  const response = await call(await mint());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ result: { data: { dropped: true } } });
  expect(queryPersonalRuntimeControlTarget).toHaveBeenCalledWith(expect.anything(), owner, sessionId);
  expect(cancelQueuedMessage).toHaveBeenCalledExactlyOnceWith(messageId);
  expect(legacyContext).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(legacySecret).not.toHaveBeenCalled();
});

it('does not reach the runtime for wrong credentials, wrong method, a mixed batch or the disabled setting', async () => {
  const { call, cancelQueuedMessage, getMetadata, legacySecret } = fixture();
  const token = await mint();
  for (const [signedToken, options] of [
    [token, { enabled: false }],
    [token, { method: 'GET' }],
    [token, { path: '/trpc/cancelQueuedMessage,answerQuestion?batch=1' }],
    [token, { headers: { 'x-kilocode-organizationid': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } }],
    [await mint({ scope: PERSONAL_RUNTIME_CONTROL_SCOPES.answerQuestion }), {}],
    [await mint({ scope: 'cloud-agent-next:sessions.read' }), {}],
    [await mint({ sid: FIXTURE_REVOKED_SESSION }), {}],
    [await mint({ amr: ['legacy_session'] }), {}],
    [await mint({ client_id: 'kilo-cli' }), {}],
  ] as const) {
    expect([401, 403]).toContain((await call(signedToken, options)).status);
  }
  expect(queryPersonalRuntimeControlTarget).not.toHaveBeenCalled();
  expect(getMetadata).not.toHaveBeenCalled();
  expect(cancelQueuedMessage).not.toHaveBeenCalled();
  expect(legacySecret).not.toHaveBeenCalled();
});

it('refuses different target, supplied tenant, foreign canonical owner, and stale runtime linkage without a mutation', async () => {
  const { call, cancelQueuedMessage, getMetadata } = fixture();
  const token = await mint();
  expect((await call(token, { body: { sessionId: otherSessionId, messageId } })).status).toBe(403);
  expect((await call(token, { body: { sessionId, messageId, organizationId: 'foreign-tenant' } })).status).toBe(403);
  expect(queryPersonalRuntimeControlTarget).not.toHaveBeenCalled();
  vi.mocked(queryPersonalRuntimeControlTarget).mockResolvedValueOnce(null);
  expect((await call(await mint({ sub: 'other-owner' }))).status).toBe(403);
  expect(getMetadata).not.toHaveBeenCalled();
  vi.mocked(queryPersonalRuntimeControlTarget).mockResolvedValueOnce({ ...target, kiloSessionId: 'stale-link' });
  expect((await call(token)).status).toBe(403);
  expect(cancelQueuedMessage).not.toHaveBeenCalled();
});
