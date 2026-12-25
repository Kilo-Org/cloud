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
  github_branch_pull_requests,
  organization_sso_domains,
  organizations,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import { createCallerForUser, createUtsBearerCallerForUser } from '@/routers/test-utils';

const PERSONAL_SESSION = 'ses_11111111111111111111111111';
const ORG_SESSION = 'ses_22222222222222222222222222';
const PERSONAL_CLOUD = 'workspace_11111111-1111-4111-8111-111111111111';
const ORG_CLOUD = 'workspace_22222222-2222-4222-8222-222222222222';

let user: User;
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
  organization = await createTestOrganization('hosted-scope', user.id, 0);
  await addUserToOrganization(organization.id, user.id, 'member');
});

beforeEach(async () => {
  mockCandidates.mockReset();
  mockLookupSummary.mockReset();
  await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.kilo_user_id, [user.id]));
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
    expect(mockCandidates.mock.calls.map(([, query]) => query.organizationId)).toEqual([
      null,
      organization.id,
    ]);
  });

  it('leaves out an organization whose SSO policy refuses the credential', async () => {
    const ssoOrganization = await createTestOrganization('hosted-scope-sso', user.id, 0);
    await db
      .update(organizations)
      .set({ external_org_id: `workos_${crypto.randomUUID()}` })
      .where(eq(organizations.id, ssoOrganization.id));
    await db.insert(organization_sso_domains).values({
      organization_id: ssoOrganization.id,
      domain: `${crypto.randomUUID()}.hosted-scope.example.com`,
    });
    const ssoSession = 'ses_33333333333333333333333333';
    const ssoRepo = 'https://github.com/o/sso-repo';
    await db.insert(cli_sessions_v2).values({
      session_id: ssoSession,
      kilo_user_id: user.id,
      organization_id: ssoOrganization.id,
      title: 'Legacy sso',
      git_url: ssoRepo,
      created_on_platform: 'cli',
    });
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: `worktree_${crypto.randomUUID()}`,
      kilo_user_id: user.id,
      organization_id: ssoOrganization.id,
      git_url: ssoRepo,
      session_manifest: [
        {
          sessionId: 'ses_ffffffffffffffffffffffffff',
          cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
          createdAt: new Date().toISOString(),
        },
      ],
    });

    try {
      const caller = await createCallerForUser(user.id);
      const listed = await caller.cliSessionsV2.list({});
      const searched = await caller.cliSessionsV2.search({ search_string: 'legacy' });
      const repositories = await caller.cliSessionsV2.recentRepositories({
        updatedSince: new Date(Date.now() - 86_400_000).toISOString(),
      });

      expect(listed.cliSessions.map(row => row.session_id).sort()).toEqual([
        PERSONAL_SESSION,
        ORG_SESSION,
      ]);
      expect(searched.results.map(row => row.session_id)).not.toContain(ssoSession);
      expect(repositories.repositories.map(row => row.gitUrl)).not.toContain(ssoRepo);
      expect(mockCandidates.mock.calls.map(([, query]) => query.organizationId)).not.toContain(
        ssoOrganization.id
      );
    } finally {
      await db
        .delete(cloud_agent_worktrees)
        .where(eq(cloud_agent_worktrees.organization_id, ssoOrganization.id));
      await db
        .delete(cli_sessions_v2)
        .where(eq(cli_sessions_v2.organization_id, ssoOrganization.id));
      await db
        .delete(organization_sso_domains)
        .where(eq(organization_sso_domains.organization_id, ssoOrganization.id));
    }
  });

  it('refuses unbounded search and filter input', async () => {
    const caller = await createCallerForUser(user.id);
    await expect(
      caller.cliSessionsV2.search({ search_string: 'x'.repeat(257) })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.cliSessionsV2.list({ gitUrl: Array.from({ length: 101 }, () => 'https://a.test/b') })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('returns no rows for an empty search needle', async () => {
    const caller = await createCallerForUser(user.id);
    const result = await caller.cliSessionsV2.search({ search_string: '#' });
    expect(result.results).toEqual([]);
    expect(mockCandidates).not.toHaveBeenCalled();
  });

  it('prefers the Session Sync title in the detail read', async () => {
    // The lookup route takes no tenant: it answers from the user's index of every tenant.
    mockLookupSummary.mockImplementation(
      async (scope: { userId: string }, identity: { sessionId?: string }) =>
        identity.sessionId === ORG_SESSION && scope.userId === user.id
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

  it('getWithRuntimeState falls back to the hosted Session Sync row when the legacy row is absent', async () => {
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, ORG_SESSION));
    mockLookupSummary.mockImplementation(
      async (scope: { userId: string }, identity: { sessionId?: string }) =>
        identity.sessionId === ORG_SESSION && scope.userId === user.id
          ? {
              ok: true,
              value: summary(
                ORG_SESSION,
                'agent_legacy_hosted',
                {
                  type: 'organization',
                  id: organization.id,
                },
                'Session Sync hosted title'
              ),
            }
          : { ok: true, value: null }
    );
    const caller = await createCallerForUser(user.id);
    await expect(
      caller.cliSessionsV2.getWithRuntimeState({ session_id: ORG_SESSION })
    ).resolves.toMatchObject({
      session_id: ORG_SESSION,
      title: 'Session Sync hosted title',
      organization_id: organization.id,
      cloud_agent_session_id: 'agent_legacy_hosted',
      runtimeState: null,
      associatedPr: null,
    });
  });

  it('keeps the legacy row PR association when the hosted Session Sync row wins', async () => {
    const gitUrl = 'https://github.com/kilo/repo';
    const prUrl = 'https://github.com/kilo/repo/pull/42';
    await db
      .update(cli_sessions_v2)
      .set({
        git_url: gitUrl,
        git_branch: 'feature/x',
        platform: 'github',
        pr_url: prUrl,
        pr_number: 42,
        pr_head_ref: 'feature/x',
        pr_head_sha: 'deadbeefcafe',
        pr_link_verified_at: '2026-01-01T00:00:00.000Z',
      })
      .where(eq(cli_sessions_v2.session_id, ORG_SESSION));
    await db.insert(github_branch_pull_requests).values({
      git_url: gitUrl,
      git_branch: 'feature/x',
      owned_by_organization_id: organization.id,
      pr_url: prUrl,
      pr_number: 42,
      pr_state: 'open',
      pr_title: 'Add feature X',
      pr_head_sha: 'deadbeefcafe',
    });
    mockLookupSummary.mockImplementation(
      async (scope: { userId: string }, identity: { sessionId?: string }) =>
        identity.sessionId === ORG_SESSION && scope.userId === user.id
          ? {
              ok: true,
              value: summary(
                ORG_SESSION,
                'agent_legacy_hosted',
                { type: 'organization', id: organization.id },
                'Session Sync org title'
              ),
            }
          : { ok: true, value: null }
    );
    try {
      const caller = await createCallerForUser(user.id);
      const result = await caller.cliSessionsV2.getWithRuntimeState({
        session_id: ORG_SESSION,
      });
      expect(result.title).toBe('Session Sync org title');
      expect(result.associatedPr).toMatchObject({
        url: prUrl,
        number: 42,
        state: 'open',
        title: 'Add feature X',
        headSha: 'deadbeefcafe',
      });
    } finally {
      await db
        .delete(github_branch_pull_requests)
        .where(eq(github_branch_pull_requests.owned_by_organization_id, organization.id));
    }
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
