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
const readManifestWorkspacesForSessions = jest.fn();
const readWorkspacePullRequests = jest.fn();
const readLatestSessionRuns = jest.fn();
const findManifestWorkspaceForCloudAgentSession = jest.fn();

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
  readManifestWorkspacesForSessions: (
    ...args: Parameters<typeof readManifestWorkspacesForSessions>
  ) => readManifestWorkspacesForSessions(...args),
  readWorkspacePullRequests: (...args: Parameters<typeof readWorkspacePullRequests>) =>
    readWorkspacePullRequests(...args),
  readLatestSessionRuns: (...args: Parameters<typeof readLatestSessionRuns>) =>
    readLatestSessionRuns(...args),
  findManifestWorkspaceForCloudAgentSession: (
    ...args: Parameters<typeof findManifestWorkspaceForCloudAgentSession>
  ) => findManifestWorkspaceForCloudAgentSession(...args),
  workspacePullRequestKey: (gitUrl: string | null, gitBranch: string | null) =>
    `${gitUrl ?? ''}\u0000${gitBranch ?? ''}`,
}));

import { readHostedSessionCandidates, readHostedSessionRow } from './hosted-session-rows';

it('answers a missing session with one lookup for all tenants', async () => {
  lookupHostedSessionSummary.mockResolvedValue({ ok: true, value: null });
  const database = {} as Parameters<typeof readHostedSessionRow>[0];

  await expect(
    readHostedSessionRow(database, 'user-1', { sessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' })
  ).resolves.toBeNull();
  expect(lookupHostedSessionSummary).toHaveBeenCalledTimes(1);
  expect(readAccessibleOrganizationIds).not.toHaveBeenCalled();
});

function selectChain(rows: unknown[]) {
  const chain = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => Promise.resolve(rows),
  };
  return chain;
}

describe('readHostedSessionRow', () => {
  it('reports the persisted cli_sessions_v2 version instead of synthesizing v2', async () => {
    lookupHostedSessionSummary.mockResolvedValue({ ok: true, value: personalSummary });
    findManifestWorkspaceForCloudAgentSession.mockResolvedValue(null);
    const database = {
      select: jest
        .fn()
        .mockReturnValueOnce(selectChain([]))
        .mockReturnValueOnce(
          selectChain([{ totalCostMicrodollars: null, title: 'Legacy title', version: 1 }])
        ),
    } as unknown as Parameters<typeof readHostedSessionRow>[0];

    const result = await readHostedSessionRow(database, USER_ID, {
      sessionId: PERSONAL_SESSION,
    });

    expect(result?.row.version).toBe(1);
  });

  it('reports unknown version 0 when the persisted row is gone', async () => {
    lookupHostedSessionSummary.mockResolvedValue({ ok: true, value: personalSummary });
    findManifestWorkspaceForCloudAgentSession.mockResolvedValue(null);
    const database = {
      select: jest.fn().mockReturnValueOnce(selectChain([])).mockReturnValueOnce(selectChain([])),
    } as unknown as Parameters<typeof readHostedSessionRow>[0];

    const result = await readHostedSessionRow(database, USER_ID, {
      sessionId: PERSONAL_SESSION,
    });

    expect(result?.row.version).toBe(0);
  });
});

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
  findManifestWorkspaceForCloudAgentSession.mockResolvedValue(null);
  readWorkspaceRegistryRows.mockImplementation(
    async (_database: unknown, scope: { organizationId: string | null }) =>
      scope.organizationId === null ? [] : [registryRow()]
  );
  readManifestWorkspacesForSessions.mockImplementation(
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
    readManifestWorkspacesForSessions.mockResolvedValue([]);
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

  it('starts the run read while the pull request read is still pending', async () => {
    listHostedSessionSummaries.mockResolvedValue({ ok: true, value: [organizationSummary] });
    const { promise: prsPromise, resolve: resolvePrs } =
      Promise.withResolvers<Map<string, unknown>>();
    readWorkspacePullRequests.mockReturnValue(prsPromise);
    const run = {
      latestRunStatus: 'completed',
      latestRunFailureKind: null,
      latestRunTerminalAt: '2026-01-01T00:00:00.000Z',
      queuedAt: null,
    };
    readLatestSessionRuns.mockResolvedValue(new Map([[ORG_CLOUD, run]]));

    const pending = readHostedSessionCandidates({} as never, {
      userId: USER_ID,
      organizationId: ORGANIZATION_ID,
      limit: 200,
    });

    for (let i = 0; i < 10 && readWorkspacePullRequests.mock.calls.length === 0; i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(readWorkspacePullRequests).toHaveBeenCalledTimes(1);
    expect(readLatestSessionRuns).toHaveBeenCalledWith(expect.anything(), [ORG_CLOUD]);

    const pr = {
      gitUrl: GIT_URL,
      gitBranch: ORG_BRANCH,
      prUrl: 'https://github.com/o/r/pull/7',
      prNumber: 7,
      prState: 'OPEN',
      prTitle: 'Overlap the reads',
    };
    resolvePrs(new Map([[`${GIT_URL}\u0000${ORG_BRANCH}`, pr]]));

    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]!.pr).toMatchObject({ prNumber: 7, prTitle: 'Overlap the reads' });
    expect(result.candidates[0]!.run).toEqual(run);
  });

  it('reads placements with only the summaries of that scope and their matched pairs', async () => {
    listHostedSessionSummaries.mockImplementation(
      async (query: { organizationId: string | null }) => ({
        ok: true,
        value: query.organizationId === null ? [personalSummary] : [organizationSummary],
      })
    );

    await readHostedSessionCandidates({} as never, {
      userId: USER_ID,
      organizationId: undefined,
      limit: 200,
    });

    const personalCall = readManifestWorkspacesForSessions.mock.calls.find(
      call => (call[1] as { organizationId: string | null }).organizationId === null
    );
    const organizationCall = readManifestWorkspacesForSessions.mock.calls.find(
      call => (call[1] as { organizationId: string | null }).organizationId === ORGANIZATION_ID
    );
    expect(personalCall?.[2]).toEqual([PERSONAL_SESSION, PERSONAL_CLOUD]);
    expect(organizationCall?.[2]).toEqual([ORG_SESSION, ORG_CLOUD]);
    expect(readWorkspacePullRequests).toHaveBeenCalledTimes(1);
    expect(readWorkspacePullRequests).toHaveBeenCalledWith(
      expect.anything(),
      { userId: USER_ID, organizationId: ORGANIZATION_ID },
      [{ gitUrl: GIT_URL, gitBranch: ORG_BRANCH }]
    );
  });

  it('derives the runtime id from the registry when the summary has none', async () => {
    const unadopted = { ...organizationSummary, cloudAgentSessionId: null };
    listHostedSessionSummaries.mockResolvedValue({ ok: true, value: [unadopted] });
    const run = {
      latestRunStatus: 'failed',
      latestRunFailureKind: 'timeout',
      latestRunTerminalAt: '2026-01-01T00:00:00.000Z',
      queuedAt: null,
    };
    readLatestSessionRuns.mockResolvedValue(new Map([[ORG_CLOUD, run]]));

    const result = await readHostedSessionCandidates({} as never, {
      userId: USER_ID,
      organizationId: ORGANIZATION_ID,
      limit: 200,
    });

    expect(readLatestSessionRuns).toHaveBeenCalledWith(expect.anything(), [ORG_CLOUD]);
    expect(result.ok).toBe(true);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]!.run).toEqual(run);
    expect(result.candidates[0]!.worktreeId).toBe('worktree_11111111-1111-4111-8111-111111111111');
  });
});
