import { Hono } from 'hono';
import { decodeProtectedHeader } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import {
  CLOUD_AGENT_NEXT_ALLOCATION_OFFERS_READ_SCOPE,
  CLOUD_AGENT_NEXT_HOSTED_WORKSPACE_SESSIONS_DELETE_PERSONAL_SCOPE,
  CLOUD_AGENT_NEXT_MESSAGE_RESULT_READ_SCOPE,
  CLOUD_AGENT_NEXT_ORG_MESSAGE_RESULT_READ_SCOPE,
  CLOUD_AGENT_NEXT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
  CLOUD_AGENT_NEXT_PENDING_INTERACTIONS_READ_SCOPE,
  CLOUD_AGENT_NEXT_PREVIEW_OPTIONS_READ_SCOPE,
  CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE,
  CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE,
  CLOUD_AGENT_NEXT_SESSION_HISTORY_HYDRATE_SCOPE,
  CLOUD_AGENT_NEXT_WORKTREES_DELETE_SOLE_SESSION_SCOPE,
  PERSONAL_RUNTIME_CONTROL_SCOPES,
} from '@kilocode/uts-contracts';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import type { Env } from '../types.js';
import type { HonoContext } from '../hono-context.js';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));
vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({
  findKiloUserPepper: vi.fn(async () => ({ pepper: null, blocked: false })),
}));
vi.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryPersonalRuntimeControlAccountAndTarget: vi.fn(async () => ({
    account: { blocked: false },
    target: null,
  })),
}));
vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn(() => ({})) }));
vi.mock('@kilocode/worker-utils/user-auth-observation', () => ({ observeUserAuth: vi.fn() }));

const { advertisedCloudAgentScopes, cloudAgentGate, operationRouteName } =
  await import('./cloud-agent-gate.js');
const { authMiddleware } = await import('../middleware/auth.js');
const { hostedCliAuth } = await import('../middleware/hosted-cli-auth.js');
const { admitPersonalRuntimeControl } = await import('../personal-runtime-control.js');
const { checkUtsSocketRevocation } = await import('../uts-socket-revocation.js');

describe('cloudAgentGate route policy', () => {
  it('advertises canonical scopes in order and derives organization route names', () => {
    expect(advertisedCloudAgentScopes).toEqual([
      CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE,
      CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE,
      CLOUD_AGENT_NEXT_HOSTED_WORKSPACE_SESSIONS_DELETE_PERSONAL_SCOPE,
      'cloud-agent-next:environment-build.read',
      ...Object.values(PERSONAL_RUNTIME_CONTROL_SCOPES),
      CLOUD_AGENT_NEXT_PENDING_INTERACTIONS_READ_SCOPE,
      CLOUD_AGENT_NEXT_PREVIEW_OPTIONS_READ_SCOPE,
      CLOUD_AGENT_NEXT_MESSAGE_RESULT_READ_SCOPE,
      CLOUD_AGENT_NEXT_ORG_MESSAGE_RESULT_READ_SCOPE,
      CLOUD_AGENT_NEXT_ALLOCATION_OFFERS_READ_SCOPE,
      CLOUD_AGENT_NEXT_SESSION_HISTORY_HYDRATE_SCOPE,
      CLOUD_AGENT_NEXT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
      CLOUD_AGENT_NEXT_WORKTREES_DELETE_SOLE_SESSION_SCOPE,
      'cloud-agent-next:worktrees.chat.create',
    ]);
    expect(operationRouteName('sessions.read', false)).toBe('sessions.read');
    expect(operationRouteName('sessions.read', true)).toBe('sessions.read.org');
    expect(operationRouteName('sessions.write', true)).toBe('sessions.write.org');
    expect(operationRouteName('sessions.prepare', true)).toBe('sessions.prepare.org');
    expect(operationRouteName('sessions.delete', true)).toBe('sessions.delete.org');
  });
});

describe('cloudAgentGate', () => {
  it('shares one cold-start verifier and revocation cache across every auth path', async () => {
    const fixture = await createUtsFixture();
    const userId = 'user-cloud-agent-gate';
    const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';
    const env = {
      ENVIRONMENT: 'development',
      UTS_FEED: fixture.feed,
      NEXTAUTH_SECRET: { get: async () => 'fixture-value' },
      HYPERDRIVE: { connectionString: 'postgres://fixture' },
      KILOCODE_BACKEND_BASE_URL: 'http://127.0.0.1:3000',
    } as unknown as Env;

    const hostedGrant = await fixture.mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      sub: userId,
      client_id: 'kilo-cli',
      sid: crypto.randomUUID(),
    });
    const hostedApp = new Hono<HonoContext>();
    hostedApp.get('/trpc/listHostedWorkspaces', async c => {
      const hosted = await hostedCliAuth(c, new URL(c.req.url));
      if (!hosted || hosted instanceof Response) return hosted ?? c.text('not found', 404);
      return Response.json({ userId: hosted.userId });
    });
    const hostedResponse = await hostedApp.request(
      '/trpc/listHostedWorkspaces',
      { headers: { authorization: `Bearer ${hostedGrant}` } },
      env
    );
    expect(hostedResponse.status).toBe(200);

    const now = Math.floor(Date.now() / 1000);
    const runtimeGrant = await fixture.mint({
      aud: 'cloud-agent-next',
      scope: PERSONAL_RUNTIME_CONTROL_SCOPES.cancelQueuedMessage,
      sub: userId,
      client_id: 'kilo-web',
      amr: ['passkey'],
      cloud_session: sessionId,
      iat: now,
      exp: now + 60,
    });
    const runtimeApp = new Hono<HonoContext>();
    runtimeApp.post('/trpc/cancelQueuedMessage', async c => {
      const authority = await admitPersonalRuntimeControl(c, runtimeGrant, new URL(c.req.url));
      if (!authority || authority instanceof Response) {
        return authority ?? c.text('not admitted', 404);
      }
      return Response.json({ userId: authority.userId });
    });
    const runtimeResponse = await runtimeApp.request(
      '/trpc/cancelQueuedMessage',
      { method: 'POST', headers: { authorization: `Bearer ${runtimeGrant}` } },
      env
    );
    expect(runtimeResponse.status).toBe(200);

    const readGrant = await fixture.mint({
      aud: 'cloud-agent-next',
      scope: 'cloud-agent-next:sessions.read',
      sub: userId,
      client_id: 'kilo-web',
      sid: crypto.randomUUID(),
    });
    const authApp = new Hono<HonoContext>();
    authApp.use('/trpc/*', authMiddleware);
    authApp.get('/trpc/getSession', c => c.json({ userId: c.get('userId') }));
    const authResponse = await authApp.request(
      '/trpc/getSession',
      { headers: { authorization: `Bearer ${readGrant}` } },
      env
    );
    expect(authResponse.status).toBe(200);

    const header = decodeProtectedHeader(readGrant);
    if (typeof header.kid !== 'string') throw new Error('fixture header missing kid');
    const revocation = await checkUtsSocketRevocation(
      { ENVIRONMENT: 'development', UTS_FEED: fixture.feed },
      () => {},
      { sub: userId, sid: crypto.randomUUID(), issuedAt: now, kid: header.kid }
    );
    expect(revocation).toBe('live');

    expect(cloudAgentGate).toBeDefined();
    expect(fixture.calls.bootstrap).toBe(1);
  });
});
