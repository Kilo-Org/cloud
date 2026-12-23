/**
 * The hosted candidate reader used by the chat list and search. With no organization filter it
 * must cover every accessible tenant, and its search must keep the branch and session-id matching
 * the retired row query had.
 */
const listHostedSessionSummaries = jest.fn();
const getHostedSessionSummaries = jest.fn();
const lookupHostedSessionSummary = jest.fn();
const readAccessibleOrganizationIds = jest.fn();
const readWorkspaceRegistryRows = jest.fn();
const readWorkspacePullRequests = jest.fn();
const readLatestSessionRuns = jest.fn();

jest.mock('./session-sync-summaries', () => ({
  listHostedSessionSummaries: (...args: Parameters<typeof listHostedSessionSummaries>) =>
    listHostedSessionSummaries(...args),
  getHostedSessionSummaries: (...args: Parameters<typeof getHostedSessionSummaries>) =>
    getHostedSessionSummaries(...args),
  lookupHostedSessionSummary: (...args: Parameters<typeof lookupHostedSessionSummary>) =>
    lookupHostedSessionSummary(...args),
}));

jest.mock('./worktree-session-manifest', () => ({
  readAccessibleOrganizationIds: (...args: Parameters<typeof readAccessibleOrganizationIds>) =>
    readAccessibleOrganizationIds(...args),
  readWorkspaceRegistryRows: (...args: Parameters<typeof readWorkspaceRegistryRows>) =>
    readWorkspaceRegistryRows(...args),
  readWorkspacePullRequests: (...args: Parameters<typeof readWorkspacePullRequests>) =>
    readWorkspacePullRequests(...args),
  readLatestSessionRuns: (...args: Parameters<typeof readLatestSessionRuns>) =>
    readLatestSessionRuns(...args),
  workspacePullRequestKey: (gitUrl: string | null, gitBranch: string | null) =>
    `${gitUrl ?? ''}\u0000${gitBranch ?? ''}`,
}));

import { lookupHostedSessionTarget, readHostedSessionCandidates } from './hosted-session-rows';

const USER_ID = 'user-1';
const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
const PERSONAL_SESSION = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const ORG_SESSION = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
const PERSONAL_CLOUD = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_CLOUD = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const GIT_URL = 'https://github.com/o/r';
const ORG_BRANCH = 'fix/%E8%AB%8B%E6%B1%82%E6%9B%B8';

function summary(sessionID: string, cloudAgentSessionId: string, tenant: object) {
  return {
    sessionID,
    tenant,
    title: `chat ${sessionID}`,
    status: 'idle',
    statusUpdatedAt: null,
    createdAt: 1,
    updatedAt: 2,
    lastActivityAt: 2,
    cloudAgentSessionId,
    createdOnPlatform: 'cloud-agent-web',
  };
}

const personalSummary = summary(PERSONAL_SESSION, PERSONAL_CLOUD, { type: 'user', id: USER_ID });
const organizationSummary = summary(ORG_SESSION, ORG_CLOUD, {
  type: 'organization',
  id: ORGANIZATION_ID,
});

function registryRow() {
  return {
    worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
    name: 'Org workspace',
    gitUrl: GIT_URL,
    gitBranch: ORG_BRANCH,
    folderId: null,
    sidebarPosition: null,
    parentWorktreeId: null,
    baseBranch: 'main',
    baseSha: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastActivityAt: null,
    tabOrder: [],
    closedSessionIds: [],
    manifest: [
      {
        sessionId: ORG_SESSION,
        cloudAgentSessionId: ORG_CLOUD,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  readAccessibleOrganizationIds.mockResolvedValue([ORGANIZATION_ID]);
  readWorkspacePullRequests.mockResolvedValue(new Map());
  readLatestSessionRuns.mockResolvedValue(new Map());
  readWorkspaceRegistryRows.mockImplementation(
    async (_database: unknown, scope: { organizationId: string | null }) =>
      scope.organizationId === null ? [] : [registryRow()]
  );
});

describe('readHostedSessionCandidates', () => {
  it('reads the personal tenant and every accessible organization', async () => {
    listHostedSessionSummaries.mockImplementation(
      async (query: { organizationId: string | null }) => ({
        ok: true,
        value: query.organizationId === null ? [personalSummary] : [organizationSummary],
      })
    );

    const result = await readHostedSessionCandidates({} as never, {
      userId: USER_ID,
      organizationId: undefined,
      limit: 200,
    });

    expect(result.ok).toBe(true);
    expect(result.candidates.map(candidate => candidate.summary.sessionID).sort()).toEqual(
      [ORG_SESSION, PERSONAL_SESSION].sort()
    );
    // Both tenant scopes share one cumulative default deadline computed before the loop.
    const deadlines = listHostedSessionSummaries.mock.calls.map(
      call => (call[0] as { deadlineAt?: number }).deadlineAt
    );
    expect(deadlines).toHaveLength(2);
    expect(typeof deadlines[0]).toBe('number');
    expect(deadlines[1]).toBe(deadlines[0]);
    expect(
      result.candidates.find(candidate => candidate.summary.sessionID === ORG_SESSION)
    ).toMatchObject({
      worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      gitBranch: ORG_BRANCH,
    });
  });

  it('matches a decoded branch and a full session id in search', async () => {
    listHostedSessionSummaries.mockResolvedValue({ ok: true, value: [] });
    getHostedSessionSummaries.mockImplementation(
      async (_scope: unknown, ids: readonly string[]) => ({
        ok: true,
        value: ids.includes(ORG_SESSION) ? [organizationSummary] : [],
      })
    );

    const byBranch = await readHostedSessionCandidates({} as never, {
      userId: USER_ID,
      organizationId: ORGANIZATION_ID,
      search: '請求書',
      limit: 200,
    });
    expect(byBranch.candidates.map(candidate => candidate.summary.sessionID)).toEqual([
      ORG_SESSION,
    ]);

    jest.clearAllMocks();
    readWorkspacePullRequests.mockResolvedValue(new Map());
    readLatestSessionRuns.mockResolvedValue(new Map());
    readWorkspaceRegistryRows.mockResolvedValue([]);
    listHostedSessionSummaries.mockResolvedValue({ ok: true, value: [] });
    getHostedSessionSummaries.mockImplementation(
      async (_scope: unknown, ids: readonly string[]) => ({
        ok: true,
        value: ids.includes(ORG_SESSION) ? [organizationSummary] : [],
      })
    );

    const byId = await readHostedSessionCandidates({} as never, {
      userId: USER_ID,
      organizationId: ORGANIZATION_ID,
      search: ORG_SESSION,
      limit: 200,
    });
    expect(byId.candidates.map(candidate => candidate.summary.sessionID)).toEqual([ORG_SESSION]);
  });

  it('fails the read when one tenant cannot answer', async () => {
    listHostedSessionSummaries.mockImplementation(
      async (query: { organizationId: string | null }) =>
        query.organizationId === null
          ? { ok: true, value: [personalSummary] }
          : { ok: false, failure: { reason: 'transport_error', status: null } }
    );

    await expect(
      readHostedSessionCandidates({} as never, {
        userId: USER_ID,
        organizationId: undefined,
        limit: 200,
      })
    ).resolves.toEqual({
      ok: false,
      failure: { reason: 'transport_error', status: null },
      candidates: [],
    });
  });
});

describe('lookupHostedSessionTarget', () => {
  it('resolves a personal session without any workspace, run, share, or legacy query', async () => {
    lookupHostedSessionSummary.mockResolvedValueOnce({ ok: true, value: personalSummary });
    const select = jest.fn();
    const database = { select, selectDistinctOn: jest.fn() };

    await expect(
      lookupHostedSessionTarget(database as never, USER_ID, { sessionId: PERSONAL_SESSION })
    ).resolves.toEqual({
      ok: true,
      target: { session_id: PERSONAL_SESSION, organization_id: null },
    });
    expect(lookupHostedSessionSummary).toHaveBeenCalledTimes(1);
    expect(lookupHostedSessionSummary).toHaveBeenCalledWith(
      { userId: USER_ID, organizationId: null },
      { sessionId: PERSONAL_SESSION }
    );
    expect(readAccessibleOrganizationIds).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  it('resolves an organization session from its tenant index', async () => {
    lookupHostedSessionSummary
      .mockResolvedValueOnce({ ok: true, value: null })
      .mockResolvedValueOnce({ ok: true, value: organizationSummary });
    const database = { select: jest.fn(), selectDistinctOn: jest.fn() };

    await expect(
      lookupHostedSessionTarget(database as never, USER_ID, { sessionId: ORG_SESSION })
    ).resolves.toEqual({
      ok: true,
      target: { session_id: ORG_SESSION, organization_id: ORGANIZATION_ID },
    });
    expect(readAccessibleOrganizationIds).toHaveBeenCalledWith(database, USER_ID);
    expect(lookupHostedSessionSummary).toHaveBeenNthCalledWith(
      2,
      { userId: USER_ID, organizationId: ORGANIZATION_ID },
      { sessionId: ORG_SESSION }
    );
    expect(database.select).not.toHaveBeenCalled();
  });

  it('returns a missing target when no tenant index has the session', async () => {
    lookupHostedSessionSummary.mockResolvedValue({ ok: true, value: null });
    const database = { select: jest.fn(), selectDistinctOn: jest.fn() };

    await expect(
      lookupHostedSessionTarget(database as never, USER_ID, { sessionId: ORG_SESSION })
    ).resolves.toEqual({ ok: true, target: null });
  });

  it('reports a Session Sync failure instead of treating it as missing', async () => {
    const failure = { reason: 'transport_error', status: null };
    lookupHostedSessionSummary.mockResolvedValueOnce({ ok: false, failure });
    const database = { select: jest.fn(), selectDistinctOn: jest.fn() };

    await expect(
      lookupHostedSessionTarget(database as never, USER_ID, { sessionId: PERSONAL_SESSION })
    ).resolves.toEqual({ ok: false, failure });
    expect(readAccessibleOrganizationIds).not.toHaveBeenCalled();
  });
});
