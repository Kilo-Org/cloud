import { Hono } from 'hono';
import { trpcServer } from '@hono/trpc-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as WorkerUtils from '@kilocode/worker-utils';
import type * as OrganizationSso from '@kilocode/worker-utils/organization-sso';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import type * as CloudAgentProfile from '@kilocode/cloud-agent-profile';
import type * as WorkspacePullRequest from './session/workspace-pull-request.js';
import type { HonoContext } from './hono-context.js';
import type { Env } from './types.js';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const tenantReads = vi.hoisted(() => ({
  ingest: undefined as
    | undefined
    | {
        getTenantCloudAgentWorkspace: (org: string | null, params: unknown) => Promise<unknown>;
        listTenantCloudAgentWorkspaces: (org: string | null, params: unknown) => Promise<unknown>;
        resolveTenantCloudAgentRootSession: (
          org: string | null,
          params: unknown
        ) => Promise<{ cloudAgentSessionId: string } | null>;
      },
}));
vi.mock('./persistence/hosted-workspace-read.js', () => ({
  getHostedWorkspace: async (_env: unknown, _ctx: unknown, params: unknown, org: string | null) =>
    tenantReads.ingest === undefined
      ? null
      : tenantReads.ingest.getTenantCloudAgentWorkspace(org ?? null, params),
  listHostedWorkspaces: async (_env: unknown, _ctx: unknown, params: unknown, org: string | null) =>
    tenantReads.ingest === undefined
      ? { items: [], nextCursor: null }
      : tenantReads.ingest.listTenantCloudAgentWorkspaces(org ?? null, params),
}));
vi.mock('./session-sync-root-sessions.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveHostedRootSessionForKiloSession: async (
    _env: unknown,
    _ctx: unknown,
    params: { userId: string; kiloSessionId: string; organizationId?: string | null }
  ) => {
    const resolved =
      tenantReads.ingest === undefined
        ? null
        : await tenantReads.ingest.resolveTenantCloudAgentRootSession(
            params.organizationId ?? null,
            { kiloUserId: params.userId, kiloSessionId: params.kiloSessionId }
          );
    return resolved === null ? { kind: 'missing' } : { kind: 'found', ...resolved };
  },
}));
// The PG reads in this suite are only tenant predicates; the real queries have their own tests.
vi.mock('./db/pg.js', () => ({
  getPgDb: () => ({
    select: () => {
      const chain: Record<string, unknown> = {
        from: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        limit: async () => [],
        orderBy: () => chain,
        then: (resolve: (value: unknown) => unknown) => resolve([]),
      };
      return chain;
    },
  }),
}));
vi.mock('@kilocode/worker-utils/kilo-token-auth', () => ({ findKiloUserPepper: vi.fn() }));
// The caller is a member of both organizations: membership alone must never admit a request.
vi.mock('@kilocode/worker-utils', async importOriginal => ({
  ...(await importOriginal<typeof WorkerUtils>()),
  hasOrganizationAccess: vi.fn(async () => true),
}));
// The hosted CLI answers the live organization SSO policy from the real database; this suite
// fixes its answer so the tenant isolation stays the subject. SSO itself has its own tests.
vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSso>()),
  admitsInteractiveOrganizationCredential: vi.fn(async () => true),
}));
vi.mock('@kilocode/cloud-agent-profile', async importOriginal => ({
  ...(await importOriginal<typeof CloudAgentProfile>()),
  listProfiles: vi.fn(async (_db: unknown, owner: { type: string }) => [
    {
      id:
        owner.type === 'user'
          ? '33333333-3333-4333-8333-333333333333'
          : '44444444-4444-4444-8444-444444444444',
      name: `${owner.type} profile`,
      description: null,
      isDefault: true,
    },
  ]),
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
const { listProfiles } = await import('@kilocode/cloud-agent-profile');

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
const organizationProfileId = '44444444-4444-4444-8444-444444444444';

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
    // Session ingest narrows every tenant read in SQL; its PostgreSQL test proves those queries.
    getTenantCloudAgentWorkspace: vi.fn(
      async (organizationId: string | null, { workspaceId }: { workspaceId: string }) =>
        workspaces[workspaceId as keyof typeof workspaces] === organizationId
          ? { workspaceId, userId, organizationId }
          : null
    ),
    listTenantCloudAgentWorkspaces: vi.fn(async (_org: string | null, _params: object) => ({
      items: [],
      nextCursor: null,
    })),
    listTenantCloudAgentRootSessions: vi.fn(async (_org: string | null, _params: object) => ({
      items: [],
      nextCursor: null,
    })),
    resolveTenantCloudAgentRootSession: vi.fn(
      async (organizationId: string | null, params: { kiloSessionId: string }) =>
        params.kiloSessionId === rootB && organizationId === organizationB
          ? { cloudAgentSessionId: 'workspace_root_b' }
          : null
    ),
    beginCloudAgentWorktreeDeletion: vi.fn(),
  };
}

async function harness() {
  const ingest = sessionIngest();
  tenantReads.ingest = ingest as never;
  const sessionSyncTenants: unknown[] = [];
  const env = {
    NEXTAUTH_SECRET: { get: async () => 'synthetic-legacy-secret' },
    INTERNAL_API_SECRET: { get: async () => 'synthetic-internal-secret' },
    PR_REFRESH_SENDER_AUTH: 'legacy',
    KILOCODE_BACKEND_BASE_URL: 'https://web.test',
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
    ENVIRONMENT: 'development',
    UTS_FEED: (await fixture).feed,
    SESSION_INGEST: ingest,
    STS: {
      mintTokens: async () => ({
        status: 'ok',
        tokens: [
          {
            status: 'issued',
            audience: 'session-sync',
            scope: 'session-sync:summaries.read',
            token: 'summary-token',
            jti: 'summary-jti',
            expiresAt: 9_999_999_999,
          },
        ],
      }),
    },
    SESSION_SYNC: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        if (body?.tenant !== undefined) sessionSyncTenants.push(body.tenant);
        return Response.json({ summaries: [], nextCursor: null });
      },
    },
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
  return { ingest, call, sessionSyncTenants };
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

    // Another tenant's workspace is as absent to the token as a missing one.
    expect((await refresh(boundA, workspaceB, organizationA)).status).toBe(404);
    expect((await refresh(await mint('write'), workspaceA)).status).toBe(404);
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
    const { ingest, call, sessionSyncTenants } = await harness();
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
    expect(ingest.listTenantCloudAgentWorkspaces.mock.calls.map(([org]) => org)).toEqual([
      organizationA,
      null,
    ]);

    expect((await call(boundA, '/kilo/session', { org: organizationA })).status).toBe(200);
    // The bound read addresses the token's tenant, not the caller's personal index.
    expect(sessionSyncTenants).toEqual([{ type: 'organization', id: organizationA }]);
    expect((await call(boundA, `/kilo/session/${rootB}`, { org: organizationA })).status).toBe(404);
    expect(ingest.resolveTenantCloudAgentRootSession).toHaveBeenCalledWith(organizationA, {
      kiloUserId: userId,
      kiloSessionId: rootB,
    });
  });

  it('shows an organization-bound token only organization profiles', async () => {
    const { call } = await harness();
    const response = await call(
      await mint('read', organizationA),
      `/trpc/listHostedWorkspaceProfiles?input=${encodeURIComponent(JSON.stringify({ kilocodeOrganizationId: organizationA }))}`,
      { org: organizationA }
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      result: {
        data: {
          personalProfiles: [],
          personalDefaultProfileId: null,
          organizationProfiles: [expect.objectContaining({ id: organizationProfileId })],
          effectiveDefaultProfileId: organizationProfileId,
        },
      },
    });
    expect(listProfiles).toHaveBeenCalledTimes(1);
  });
});
