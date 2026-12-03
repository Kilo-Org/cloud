import { Hono } from 'hono';
import { trpcServer } from '@hono/trpc-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as WorkerUtils from '@kilocode/worker-utils';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import type * as WorkspacePullRequest from './session/workspace-pull-request.js';
import type { HonoContext } from './hono-context.js';
import type { Env } from './types.js';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));
vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({ findKiloUserPepper: vi.fn() }));
// The caller is a member of both organizations: membership alone must never admit a request.
vi.mock('@kilocode/worker-utils', async importOriginal => ({
  ...(await importOriginal<typeof WorkerUtils>()),
  hasOrganizationAccess: vi.fn(async () => true),
}));
vi.mock('./session/workspace-pull-request.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspacePullRequest>()),
  readWorkspacePullRequestSummaries: vi.fn(async () => new Map()),
}));

const { authMiddleware } = await import('./middleware/auth.js');
const { hostedCliAuth } = await import('./middleware/hosted-cli-auth.js');
const { appRouter } = await import('./router.js');
const { createTrpcContext } = await import('./trpc-context.js');
const { handleKiloFacadeRequest } = await import('./kilo-facade/user-kilo-facade.js');
const { hasOrganizationAccess } = await import('@kilocode/worker-utils');

const fixture = createUtsFixture();
const userId = 'user-in-two-organizations';
const organizationA = '11111111-1111-4111-8111-111111111111';
const organizationB = '22222222-2222-4222-8222-222222222222';
const workspaces = {
  'worktree_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa': organizationA,
  'worktree_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb': organizationB,
} as const;
const [workspaceA, workspaceB] = Object.keys(workspaces) as (keyof typeof workspaces)[];
const rootB = 'ses_22222222222222222222222222';

const mint = async (scope: 'read' | 'write' | 'delete', org?: string) =>
  (await fixture).mint({
    aud: 'cloud-agent-next',
    scope: `cloud-agent-next:sessions.${scope}`,
    sub: userId,
    client_id: 'kilo-cli',
    ...(org === undefined ? {} : { org }),
  });

function sessionIngest() {
  return {
    getCloudAgentWorkspace: vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
      workspaceId,
      userId,
      organizationId: workspaces[workspaceId as keyof typeof workspaces],
    })),
    listCloudAgentWorkspaces: vi.fn(async (_params: object) => ({ items: [], nextCursor: null })),
    listCloudAgentRootSessions: vi.fn(async (_params: object) => ({ items: [], nextCursor: null })),
    // Session ingest narrows the lookup in SQL; its PostgreSQL test proves that query.
    resolveCloudAgentRootSessionForKiloSession: vi.fn(
      async (params: { kiloSessionId: string; organizationId?: string | null }) =>
        params.kiloSessionId === rootB &&
        (params.organizationId === undefined || params.organizationId === organizationB)
          ? { cloudAgentSessionId: 'workspace_root_b' }
          : null
    ),
    beginCloudAgentWorktreeDeletion: vi.fn(),
  };
}

async function harness() {
  const ingest = sessionIngest();
  const env = {
    NEXTAUTH_SECRET: { get: async () => 'synthetic-legacy-secret' },
    INTERNAL_API_SECRET: { get: async () => 'synthetic-internal-secret' },
    PR_REFRESH_SENDER_AUTH: 'legacy',
    KILOCODE_BACKEND_BASE_URL: 'https://web.test',
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
    USER_BEARER_ACCEPT: 'legacy-and-uts',
    ENVIRONMENT: 'development',
    UTS_FEED: (await fixture).feed,
    SESSION_INGEST: ingest,
  } as unknown as Env;
  const app = new Hono<HonoContext>();
  app.use('/trpc/*', authMiddleware);
  app.use(
    '/trpc/*',
    trpcServer({ router: appRouter, endpoint: '/trpc', createContext: createTrpcContext })
  );
  app.get('/kilo/*', async c => {
    const hosted = await hostedCliAuth(c, new URL(c.req.url));
    if (!hosted) return c.notFound();
    if (hosted instanceof Response) return hosted;
    return handleKiloFacadeRequest({
      request: c.req.raw,
      env: c.env,
      userId: hosted.userId,
      tenant: hosted.tenant,
      authToken: hosted.token,
    });
  });
  const call = (
    token: string,
    path: string,
    { org, body }: { org?: string; body?: unknown } = {}
  ) =>
    app.request(
      path,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(org === undefined ? {} : { 'x-kilocode-organizationid': org }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env
    );
  return { ingest, call };
}

const fetchSpy = vi.fn(async (_url: string, _init: RequestInit) =>
  Response.json({ status: 'no_pr', retryAt: null })
);

describe('hosted CLI tenant', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchSpy);
    vi.mocked(findKiloUserPepper).mockResolvedValue({ pepper: null, blocked: false });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('refreshes a pull request only in the organization the token is bound to', async () => {
    const { call } = await harness();
    const boundA = await mint('write', organizationA);
    const refresh = (token: string, workspaceId: string, org?: string) =>
      call(token, '/trpc/refreshHostedWorkspacePullRequest', { org, body: { workspaceId } });

    expect((await refresh(boundA, workspaceB, organizationA)).status).toBe(403);
    expect((await refresh(await mint('write'), workspaceA)).status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();

    expect((await refresh(boundA, workspaceA, organizationA)).status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const body = fetchSpy.mock.calls[0]?.[1].body;
    expect(typeof body).toBe('string');
    expect(JSON.parse(typeof body === 'string' ? body : '')).toEqual({
      workspaceId: workspaceA,
      userId,
      organizationId: organizationA,
    });
    expect(hasOrganizationAccess).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: userId,
      organizationId: organizationA,
    });
  });

  it('deletes a worktree only in the tenant the token is bound to', async () => {
    const { ingest, call } = await harness();
    const boundA = await mint('delete', organizationA);
    for (const input of [
      { worktreeId: workspaceB, kilocodeOrganizationId: organizationB },
      { worktreeId: workspaceB },
    ]) {
      const response = await call(boundA, '/trpc/deleteWorktree', {
        org: organizationA,
        body: input,
      });
      expect(response.status, JSON.stringify(input)).toBe(403);
    }
    const personal = await call(await mint('delete'), '/trpc/deleteWorktree', {
      body: { worktreeId: workspaceA, kilocodeOrganizationId: organizationA },
    });
    expect(personal.status).toBe(403);
    expect(ingest.beginCloudAgentWorktreeDeletion).not.toHaveBeenCalled();
  });

  it('reads workspaces and sessions only in the bound tenant', async () => {
    const { ingest, call } = await harness();
    const boundA = await mint('read', organizationA);

    const detail = await call(
      boundA,
      `/trpc/getHostedWorkspace?input=${encodeURIComponent(JSON.stringify({ workspaceId: workspaceB }))}`,
      { org: organizationA }
    );
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ result: { data: null } });

    expect(
      (await call(boundA, '/trpc/listHostedWorkspaces?input=%7B%7D', { org: organizationA })).status
    ).toBe(200);
    expect((await call(await mint('read'), '/trpc/listHostedWorkspaces?input=%7B%7D')).status).toBe(
      200
    );
    expect(ingest.listCloudAgentWorkspaces.mock.calls.map(([params]) => params)).toEqual([
      expect.objectContaining({ kiloUserId: userId, organizationId: organizationA }),
      expect.objectContaining({ kiloUserId: userId, organizationId: null }),
    ]);

    expect((await call(boundA, '/kilo/session', { org: organizationA })).status).toBe(200);
    expect(ingest.listCloudAgentRootSessions).toHaveBeenCalledWith(
      expect.objectContaining({ kiloUserId: userId, organizationId: organizationA })
    );
    expect((await call(boundA, `/kilo/session/${rootB}`, { org: organizationA })).status).toBe(404);
    expect(ingest.resolveCloudAgentRootSessionForKiloSession).toHaveBeenCalledWith({
      kiloUserId: userId,
      kiloSessionId: rootB,
      organizationId: organizationA,
    });
  });
});
