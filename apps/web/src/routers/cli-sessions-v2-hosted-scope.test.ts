/**
 * The hosted arm of the chat list and search must use the same tenant scope as the SQL arm: a
 * personal-only UTS bearer never sees organization rows, and a web caller with no organization
 * filter sees every tenant. The detail read prefers the Session Sync title.
 */
/* eslint-disable import/first -- the fakes must be installed before the module under test loads */

const mockCandidates = jest.fn();
const mockLookupSummary = jest.fn();

jest.mock('@/lib/cloud-agent/session-sync-summaries', () => ({
  hostedSummariesConfigured: () => true,
  logHostedSummaryFallback: jest.fn(),
  listHostedSessionSummaries: jest.fn(),
  getHostedSessionSummaries: jest.fn(),
  lookupHostedSessionSummary: (...args: Parameters<typeof mockLookupSummary>) =>
    mockLookupSummary(...args),
}));

jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: jest.fn(),
}));

const mockRenameHosted = jest.fn();
jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: jest.fn(() => ({
    getSessionIfPresent: jest.fn(async () => null),
    getPreparationAttempts: jest.fn(async () => []),
    renameHostedWorkspaceSession: mockRenameHosted,
  })),
}));
jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: jest.fn(async () => ({ token: 'test-cloud-agent-control-token' })),
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@kilocode/web-shared/lib/config.server'
  );
  return {
    ...actual,
    SESSION_INGEST_WORKER_URL: 'https://test-ingest.example.com',
  };
});
jest.mock('@/lib/auth/kilo-token-signing', () => {
  const actual: Record<string, unknown> = jest.requireActual('@/lib/auth/kilo-token-signing');
  return {
    ...actual,
    generateBoundedInternalServiceToken: jest.fn(async () => 'test-internal-token'),
  };
});

jest.mock('@/lib/cloud-agent/hosted-session-rows', () => {
  const actual = jest.requireActual('@/lib/cloud-agent/hosted-session-rows') as Record<
    string,
    unknown
  >;
  return {
    ...actual,
    readHostedSessionCandidates: (...args: Parameters<typeof mockCandidates>) =>
      mockCandidates(...args),
  };
});

import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  shared_cloud_agent_sessions,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import { createCallerForUser, createUtsBearerCallerForUser } from '@/routers/test-utils';
import { cliSessionsV2Router } from '@/routers/cli-sessions-v2-router';

const PERSONAL_SESSION = 'ses_11111111111111111111111111';
const ORG_SESSION = 'ses_22222222222222222222222222';
const PERSONAL_CLOUD = 'workspace_11111111-1111-4111-8111-111111111111';
const ORG_CLOUD = 'workspace_22222222-2222-4222-8222-222222222222';

let user: User;
let otherUser: User;
let organization: Organization;

function summary(sessionID: string, cloudAgentSessionId: string, tenant: object, title: string) {
  return {
    sessionID,
    tenant,
    title,
    status: 'idle',
    statusUpdatedAt: null,
    createdAt: 1,
    updatedAt: 2,
    lastActivityAt: 2,
    cloudAgentSessionId,
    createdOnPlatform: 'cloud-agent-web',
  };
}

function candidate(sessionID: string, cloudAgentSessionId: string, tenant: object, title: string) {
  return {
    summary: summary(sessionID, cloudAgentSessionId, tenant, title),
    worktreeId: null,
    gitUrl: null,
    gitBranch: null,
    run: undefined,
    pr: null,
  };
}

const personalCandidate = () =>
  candidate(PERSONAL_SESSION, PERSONAL_CLOUD, { type: 'user', id: user.id }, 'Hosted personal');
const organizationCandidate = () =>
  candidate(ORG_SESSION, ORG_CLOUD, { type: 'organization', id: organization.id }, 'Hosted org');

beforeAll(async () => {
  user = await insertTestUser({
    google_user_email: 'cli-sessions-hosted-scope@example.com',
    google_user_name: 'Hosted Scope User',
  });
  otherUser = await insertTestUser({
    google_user_email: 'cli-sessions-hosted-scope-other@example.com',
    google_user_name: 'Hosted Scope Other User',
  });
  organization = await createTestOrganization('hosted-scope', user.id, 0);
  await addUserToOrganization(organization.id, user.id, 'member');
});

beforeEach(async () => {
  mockCandidates.mockReset();
  mockLookupSummary.mockReset();
  await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.kilo_user_id, [user.id]));
  await db
    .delete(shared_cloud_agent_sessions)
    .where(inArray(shared_cloud_agent_sessions.kilo_user_id, [user.id, otherUser.id]));
  await db.insert(cli_sessions_v2).values([
    {
      session_id: PERSONAL_SESSION,
      cloud_agent_session_id: PERSONAL_CLOUD,
      kilo_user_id: user.id,
      organization_id: null,
      title: 'Legacy personal',
      created_on_platform: 'cloud-agent-web',
    },
    {
      session_id: ORG_SESSION,
      cloud_agent_session_id: ORG_CLOUD,
      kilo_user_id: user.id,
      organization_id: organization.id,
      title: 'Legacy org',
      created_on_platform: 'cloud-agent-web',
    },
  ]);
  mockCandidates.mockImplementation(
    async (_database: unknown, query: { organizationId: string | null | undefined }) => ({
      ok: true,
      candidates:
        query.organizationId === null
          ? [personalCandidate()]
          : query.organizationId === undefined
            ? [personalCandidate(), organizationCandidate()]
            : [organizationCandidate()],
    })
  );
});

afterEach(async () => {
  await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
  await db
    .delete(shared_cloud_agent_sessions)
    .where(inArray(shared_cloud_agent_sessions.kilo_user_id, [user.id, otherUser.id]));
});

function hostedCandidate(
  sessionID: string,
  title: string,
  lastActivityAt: number,
  tenant: object = { type: 'user', id: user.id }
) {
  return {
    summary: {
      sessionID,
      tenant,
      title,
      status: 'idle',
      statusUpdatedAt: null,
      createdAt: lastActivityAt,
      updatedAt: lastActivityAt,
      lastActivityAt,
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
      createdOnPlatform: 'cloud-agent-web',
    },
    worktreeId: null,
    gitUrl: null,
    gitBranch: null,
    run: undefined,
    pr: null,
  };
}

describe('hosted list and search tenant scope', () => {
  it('lists only personal hosted rows for a UTS bearer', async () => {
    const caller = await createUtsBearerCallerForUser(user.id);
    const result = await caller.cliSessionsV2.list({ organizationId: undefined });
    expect(mockCandidates).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockCandidates.mock.calls[0]?.[1])).toContain('"organizationId":null');
    expect(result.cliSessions.map(row => row.session_id)).toEqual([PERSONAL_SESSION]);
  });

  it('keeps a dual-written hosted row whose Session Sync summary is missing', async () => {
    mockCandidates.mockResolvedValueOnce({ ok: true, candidates: [] });
    const caller = await createCallerForUser(user.id);

    const result = await caller.cliSessionsV2.list({ organizationId: null });

    // The row exists in the manifest and in cli_sessions_v2 but not yet in the summary index;
    // excluding every hosted row from the SQL arm would drop it from the list entirely.
    expect(result.cliSessions.map(row => row.session_id)).toEqual([PERSONAL_SESSION]);
  });

  it('searches only personal hosted rows for a UTS bearer', async () => {
    const caller = await createUtsBearerCallerForUser(user.id);
    const result = await caller.cliSessionsV2.search({ search_string: 'Hosted' });
    expect(result.results.map(row => row.session_id)).toEqual([PERSONAL_SESSION]);
    expect(mockCandidates).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: null, search: 'hosted' })
    );
  });

  it('lists every tenant for a web caller with no organization filter', async () => {
    const caller = await createCallerForUser(user.id);
    const result = await caller.cliSessionsV2.list({ organizationId: undefined });
    expect(result.cliSessions.map(row => row.session_id).sort()).toEqual(
      [PERSONAL_SESSION, ORG_SESSION].sort()
    );
    expect(mockCandidates).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: undefined })
    );
  });

  it('returns no rows for an empty search needle', async () => {
    const caller = await createCallerForUser(user.id);
    const result = await caller.cliSessionsV2.search({ search_string: '#' });
    expect(result.results).toEqual([]);
    expect(mockCandidates).not.toHaveBeenCalled();
  });

  it('prefers the Session Sync title in the detail read', async () => {
    mockLookupSummary.mockImplementation(
      async (scope: { organizationId: string | null }, identity: { sessionId?: string }) =>
        identity.sessionId === ORG_SESSION && scope.organizationId === organization.id
          ? {
              ok: true,
              value: summary(
                ORG_SESSION,
                ORG_CLOUD,
                {
                  type: 'organization',
                  id: organization.id,
                },
                'Session Sync org title'
              ),
            }
          : { ok: true, value: null }
    );
    const caller = await createCallerForUser(user.id);
    await expect(caller.cliSessionsV2.get({ session_id: ORG_SESSION })).resolves.toMatchObject({
      title: 'Session Sync org title',
    });
  });

  it('renames a hosted chat with no legacy row through the Cloud Agent control plane', async () => {
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
    mockLookupSummary.mockImplementation(
      async (_scope: unknown, identity: { sessionId?: string }) =>
        identity.sessionId === PERSONAL_SESSION
          ? {
              ok: true,
              value: summary(
                PERSONAL_SESSION,
                PERSONAL_CLOUD,
                { type: 'user', id: user.id },
                'New session - 2026-12-10T00:00:00.000Z'
              ),
            }
          : { ok: true, value: null }
    );
    mockRenameHosted.mockResolvedValue({ title: 'Renamed hosted chat' });
    const caller = await createCallerForUser(user.id);

    await expect(
      caller.cliSessionsV2.rename({ session_id: PERSONAL_SESSION, title: 'Renamed hosted chat' })
    ).resolves.toEqual({ title: 'Renamed hosted chat' });
    expect(mockRenameHosted).toHaveBeenCalledWith({
      kiloSessionId: PERSONAL_SESSION,
      title: 'Renamed hosted chat',
    });
  });

  it('pages a merged list across both sources without a legacy row for the hosted chats', async () => {
    const localA = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    const localB = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const hostedA = 'ses_cccccccccccccccccccccccccc';
    const hostedB = 'ses_dddddddddddddddddddddddddd';
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
    await db.insert(cli_sessions_v2).values([
      {
        session_id: localA,
        kilo_user_id: user.id,
        organization_id: null,
        title: 'Local A',
        last_activity_at: '2026-06-04T10:00:00.000Z',
        created_at: '2026-06-04T10:00:00.000Z',
        created_on_platform: 'cli',
      },
      {
        session_id: localB,
        kilo_user_id: user.id,
        organization_id: null,
        title: 'Local B',
        last_activity_at: '2026-06-04T08:00:00.000Z',
        created_at: '2026-06-04T08:00:00.000Z',
        created_on_platform: 'cli',
      },
    ]);
    mockCandidates.mockResolvedValue({
      ok: true,
      candidates: [
        hostedCandidate(hostedA, 'Hosted A', Date.parse('2026-06-04T09:00:00.000Z')),
        hostedCandidate(hostedB, 'Hosted B', Date.parse('2026-06-04T07:00:00.000Z')),
      ],
    });

    const caller = await createCallerForUser(user.id);
    const first = await caller.cliSessionsV2.list({
      organizationId: null,
      limit: 2,
      orderBy: 'activity',
    });
    expect(first.cliSessions.map(row => row.session_id)).toEqual([localA, hostedA]);
    expect(first.nextCursor).toBe('2026-06-04T09:00:00.000Z');

    const second = await caller.cliSessionsV2.list({
      organizationId: null,
      limit: 2,
      orderBy: 'activity',
      cursor: first.nextCursor!,
    });
    expect(second.cliSessions.map(row => row.session_id)).toEqual([localB, hostedB]);
    expect(second.nextCursor).toBeNull();
  });

  it('pages a merged search across both sources without a legacy row for the hosted chats', async () => {
    const localA = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    const localB = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const hostedA = 'ses_cccccccccccccccccccccccccc';
    const hostedB = 'ses_dddddddddddddddddddddddddd';
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
    await db.insert(cli_sessions_v2).values([
      {
        session_id: localA,
        kilo_user_id: user.id,
        organization_id: null,
        title: 'Page local A',
        last_activity_at: '2026-06-04T10:00:00.000Z',
        created_at: '2026-06-04T10:00:00.000Z',
        created_on_platform: 'cli',
      },
      {
        session_id: localB,
        kilo_user_id: user.id,
        organization_id: null,
        title: 'Page local B',
        last_activity_at: '2026-06-04T08:00:00.000Z',
        created_at: '2026-06-04T08:00:00.000Z',
        created_on_platform: 'cli',
      },
    ]);
    mockCandidates.mockResolvedValue({
      ok: true,
      candidates: [
        hostedCandidate(hostedA, 'Page hosted A', Date.parse('2026-06-04T09:00:00.000Z')),
        hostedCandidate(hostedB, 'Page hosted B', Date.parse('2026-06-04T07:00:00.000Z')),
      ],
    });

    const caller = await createCallerForUser(user.id);
    const first = await caller.cliSessionsV2.search({
      search_string: 'page',
      limit: 2,
      offset: 0,
      orderBy: 'activity',
    });
    expect(first.results.map(row => row.session_id)).toEqual([localA, hostedA]);
    expect(first.nextCursor).toBe(2);

    const second = await caller.cliSessionsV2.search({
      search_string: 'page',
      limit: 2,
      offset: first.nextCursor!,
      orderBy: 'activity',
    });
    expect(second.results.map(row => row.session_id)).toEqual([localB, hostedB]);
    expect(second.nextCursor).toBeNull();
  });

  it('excludes an organization repository from a personal-only bearer', async () => {
    const organizationRepo = 'https://github.com/o/org-repo';
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: `worktree_${crypto.randomUUID()}`,
      kilo_user_id: user.id,
      organization_id: organization.id,
      git_url: organizationRepo,
      session_manifest: [
        {
          sessionId: 'ses_eeeeeeeeeeeeeeeeeeeeeeeeee',
          cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    const updatedSince = new Date(Date.now() - 86_400_000).toISOString();

    const uts = await createUtsBearerCallerForUser(user.id);
    const utsRepositories = await uts.cliSessionsV2.recentRepositories({
      organizationId: undefined,
      updatedSince,
    });
    expect(utsRepositories.repositories.map(row => row.gitUrl)).not.toContain(organizationRepo);

    const web = await createCallerForUser(user.id);
    const webRepositories = await web.cliSessionsV2.recentRepositories({
      organizationId: undefined,
      updatedSince,
    });
    expect(webRepositories.repositories.map(row => row.gitUrl)).toContain(organizationRepo);
  });

  it('merges mixed pages across both sources', async () => {
    await db.insert(cli_sessions_v2).values([
      {
        session_id: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
        kilo_user_id: user.id,
        organization_id: null,
        title: 'Local one',
        created_on_platform: 'cli',
      },
      {
        session_id: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
        kilo_user_id: user.id,
        organization_id: null,
        title: 'Local two',
        created_on_platform: 'cli',
      },
    ]);
    const caller = await createCallerForUser(user.id);
    const first = await caller.cliSessionsV2.list({ organizationId: null, limit: 2 });
    expect(first.cliSessions).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const second = await caller.cliSessionsV2.list({
      organizationId: null,
      limit: 2,
      cursor: first.nextCursor!,
    });
    expect(second.cliSessions.length).toBeGreaterThan(0);
    const ids = [...first.cliSessions, ...second.cliSessions].map(row => row.session_id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(PERSONAL_SESSION);
  });
});

describe('rowless hosted share revocation', () => {
  const ROWLESS_PUBLIC_ID = '33333333-3333-4333-8333-333333333333';

  function mockRowlessSummary(
    sessionId: string,
    cloudAgentSessionId: string,
    tenant: { type: 'user'; id: string } | { type: 'organization'; id: string }
  ) {
    const expectedOrganizationId = tenant.type === 'organization' ? tenant.id : null;
    mockLookupSummary.mockImplementation(
      async (
        scope: { userId: string; organizationId: string | null },
        identity: { sessionId?: string }
      ) =>
        scope.userId === user.id &&
        scope.organizationId === expectedOrganizationId &&
        identity.sessionId === sessionId
          ? { ok: true, value: summary(sessionId, cloudAgentSessionId, tenant, 'Rowless hosted') }
          : { ok: true, value: null }
    );
  }

  async function insertRowlessShare(options: {
    sessionId: string;
    cloudAgentSessionId: string;
    organizationId: string | null;
  }) {
    await db.insert(shared_cloud_agent_sessions).values({
      public_id: ROWLESS_PUBLIC_ID,
      kilo_user_id: user.id,
      organization_id: options.organizationId,
      session_id: options.sessionId,
      cloud_agent_session_id: options.cloudAgentSessionId,
      include_new_messages: true,
    });
  }

  it('lets the owner revoke a live rowless share and clears the authorized detail state', async () => {
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
    await insertRowlessShare({
      sessionId: PERSONAL_SESSION,
      cloudAgentSessionId: PERSONAL_CLOUD,
      organizationId: null,
    });
    mockRowlessSummary(PERSONAL_SESSION, PERSONAL_CLOUD, { type: 'user', id: user.id });
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    try {
      const owner = await createCallerForUser(user.id);
      await expect(
        owner.cliSessionsV2.get({ session_id: PERSONAL_SESSION })
      ).resolves.toMatchObject({ public_id: ROWLESS_PUBLIC_ID });
      await expect(owner.cliSessionsV2.unshare({ session_id: PERSONAL_SESSION })).resolves.toEqual({
        success: true,
      });
      expect(fetchSpy).toHaveBeenCalledWith(
        `https://test-ingest.example.com/api/session/${encodeURIComponent(PERSONAL_SESSION)}/unshare`,
        expect.objectContaining({ method: 'POST' })
      );
      await db
        .update(shared_cloud_agent_sessions)
        .set({ revoked_at: new Date().toISOString() })
        .where(eq(shared_cloud_agent_sessions.public_id, ROWLESS_PUBLIC_ID));
      await expect(
        owner.cliSessionsV2.get({ session_id: PERSONAL_SESSION })
      ).resolves.toMatchObject({ public_id: null });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('denies a non-owner unshare of a rowless hosted chat', async () => {
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
    await insertRowlessShare({
      sessionId: PERSONAL_SESSION,
      cloudAgentSessionId: PERSONAL_CLOUD,
      organizationId: null,
    });
    mockRowlessSummary(PERSONAL_SESSION, PERSONAL_CLOUD, { type: 'user', id: user.id });
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    try {
      const nonOwner = await createCallerForUser(otherUser.id);
      await expect(
        nonOwner.cliSessionsV2.unshare({ session_id: PERSONAL_SESSION })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(fetchSpy).not.toHaveBeenCalled();
      const [share] = await db
        .select({ revokedAt: shared_cloud_agent_sessions.revoked_at })
        .from(shared_cloud_agent_sessions)
        .where(eq(shared_cloud_agent_sessions.public_id, ROWLESS_PUBLIC_ID));
      expect(share?.revokedAt).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('denies a wrong-tenant caller unshare of a rowless hosted chat', async () => {
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
    await insertRowlessShare({
      sessionId: ORG_SESSION,
      cloudAgentSessionId: ORG_CLOUD,
      organizationId: organization.id,
    });
    mockRowlessSummary(ORG_SESSION, ORG_CLOUD, { type: 'organization', id: organization.id });
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    try {
      const wrongTenant = cliSessionsV2Router.createCaller({
        user,
        userBearerFamily: 'uts',
        signedOrganizationId: crypto.randomUUID(),
      });
      await expect(wrongTenant.unshare({ session_id: ORG_SESSION })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      const [share] = await db
        .select({ revokedAt: shared_cloud_agent_sessions.revoked_at })
        .from(shared_cloud_agent_sessions)
        .where(eq(shared_cloud_agent_sessions.public_id, ROWLESS_PUBLIC_ID));
      expect(share?.revokedAt).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('does not report another owner, session or tenant share on the authorized detail', async () => {
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
    await db.insert(shared_cloud_agent_sessions).values([
      {
        public_id: '44444444-4444-4444-8444-444444444444',
        kilo_user_id: otherUser.id,
        organization_id: null,
        session_id: PERSONAL_SESSION,
        cloud_agent_session_id: PERSONAL_CLOUD,
        include_new_messages: true,
      },
      {
        public_id: '55555555-5555-4555-8555-555555555555',
        kilo_user_id: user.id,
        organization_id: null,
        session_id: 'ses_33333333333333333333333333',
        cloud_agent_session_id: PERSONAL_CLOUD,
        include_new_messages: true,
      },
      {
        public_id: '66666666-6666-4666-8666-666666666666',
        kilo_user_id: user.id,
        organization_id: organization.id,
        session_id: PERSONAL_SESSION,
        cloud_agent_session_id: PERSONAL_CLOUD,
        include_new_messages: true,
      },
    ]);
    mockRowlessSummary(PERSONAL_SESSION, PERSONAL_CLOUD, { type: 'user', id: user.id });
    const owner = await createCallerForUser(user.id);
    await expect(owner.cliSessionsV2.get({ session_id: PERSONAL_SESSION })).resolves.toMatchObject({
      public_id: null,
    });
  });

  it('binds an organization hosted share to the organization tenant', async () => {
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
    await db.insert(shared_cloud_agent_sessions).values({
      public_id: '77777777-7777-4777-8777-777777777777',
      kilo_user_id: user.id,
      organization_id: null,
      session_id: ORG_SESSION,
      cloud_agent_session_id: ORG_CLOUD,
      include_new_messages: true,
    });
    mockRowlessSummary(ORG_SESSION, ORG_CLOUD, { type: 'organization', id: organization.id });
    const owner = await createCallerForUser(user.id);
    await expect(owner.cliSessionsV2.get({ session_id: ORG_SESSION })).resolves.toMatchObject({
      public_id: null,
    });

    await db
      .delete(shared_cloud_agent_sessions)
      .where(eq(shared_cloud_agent_sessions.public_id, '77777777-7777-4777-8777-777777777777'));
    await db.insert(shared_cloud_agent_sessions).values({
      public_id: '88888888-8888-4888-8888-888888888888',
      kilo_user_id: user.id,
      organization_id: organization.id,
      session_id: ORG_SESSION,
      cloud_agent_session_id: ORG_CLOUD,
      include_new_messages: true,
    });
    await expect(owner.cliSessionsV2.get({ session_id: ORG_SESSION })).resolves.toMatchObject({
      public_id: '88888888-8888-4888-8888-888888888888',
    });
  });
});
