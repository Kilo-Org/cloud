/**
 * The strict hosted-session row resolver: Session Sync and the workspace manifest are
 * authoritative, and cli_sessions_v2 is read only after the shared truth table allows it.
 */
const findManifestWorkspaceForCloudAgentSession = jest.fn();
const findManifestWorkspaceForSession = jest.fn();
const readAccessibleOrganizationIds = jest.fn();
const readWorkspaceRegistryRows = jest.fn();
const readWorkspacePullRequests = jest.fn();
const readLatestSessionRuns = jest.fn();

jest.mock('./session-sync-summaries', () => ({
  hostedSummariesConfigured: () => true,
  hostedSessionIdentityReader: async () => ({ ok: false, status: null, code: 'unconfigured' }),
  listHostedSessionSummaries: jest.fn(),
  getHostedSessionSummaries: jest.fn(),
  lookupHostedSessionSummary: jest.fn(async () => ({ ok: true, value: null })),
}));

jest.mock('./worktree-session-manifest', () => ({
  findManifestWorkspaceForCloudAgentSession: (
    ...args: Parameters<typeof findManifestWorkspaceForCloudAgentSession>
  ) => findManifestWorkspaceForCloudAgentSession(...args),
  findManifestWorkspaceForSession: (...args: Parameters<typeof findManifestWorkspaceForSession>) =>
    findManifestWorkspaceForSession(...args),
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

import {
  cli_session_retirements,
  cli_sessions_v2,
  cloud_agent_worktrees,
  organizations,
  shared_cloud_agent_sessions,
} from '@kilocode/db/schema';
import type { SessionSyncIdentityReader } from '@kilocode/worker-utils/cloud-agent-session-access';
import { resolveHostedSessionRow, readHostedSessionRow } from './hosted-session-rows';

const USER = 'user-1';
const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const KILO = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const CHILD = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
const CLOUD = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WORKTREE = 'worktree_11111111-1111-4111-8111-111111111111';

const summary = (overrides: Record<string, unknown> = {}) => ({
  sessionID: KILO,
  tenant: { type: 'user' as const, id: USER },
  title: 'Hosted chat',
  status: 'idle',
  statusUpdatedAt: null,
  createdAt: 1,
  updatedAt: 2,
  lastActivityAt: 3,
  cloudAgentSessionId: CLOUD,
  createdOnPlatform: 'cloud-agent-web',
  ...overrides,
});

const live = (overrides: Record<string, unknown> = {}, lineage: unknown = { kind: 'hosted' }) => ({
  outcome: 'live',
  summary: summary(overrides),
  lineage,
});

function fakeDb(plan: Iterable<readonly [unknown, unknown[][]]>) {
  const tables = new Map<unknown, unknown[][]>();
  for (const [table, queue] of plan) tables.set(table, [...queue]);
  const selected: string[] = [];
  const names = new Map<unknown, string>([
    [cli_sessions_v2, 'cli_sessions_v2'],
    [cloud_agent_worktrees, 'cloud_agent_worktrees'],
    [cli_session_retirements, 'cli_session_retirements'],
    [organizations, 'organizations'],
    [shared_cloud_agent_sessions, 'shared_cloud_agent_sessions'],
  ]);
  const db = {
    select: jest.fn(() => {
      let table: unknown;
      const chain: {
        from: (value: unknown) => typeof chain;
        leftJoin: () => typeof chain;
        where: () => typeof chain;
        orderBy: () => typeof chain;
        limit: (count: number) => Promise<unknown[]>;
      } = {
        from: value => {
          table = value;
          selected.push(names.get(value) ?? 'unknown');
          return chain;
        },
        leftJoin: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: async count => {
          const queue = tables.get(table);
          const rows = queue?.shift() ?? [];
          return rows.slice(0, count);
        },
      };
      return chain;
    }),
  };
  return { db, selected };
}

function readerReturning(...responses: unknown[]) {
  const readSessionSync: SessionSyncIdentityReader = async () => {
    const response = responses.shift();
    if (response === undefined) return { ok: false, status: null, code: 'transport_error' };
    if (response !== null && typeof response === 'object' && 'ok' in response) {
      return response as Awaited<ReturnType<SessionSyncIdentityReader>>;
    }
    return { ok: true, value: response as never };
  };
  return readSessionSync;
}

beforeEach(() => {
  jest.clearAllMocks();
  readAccessibleOrganizationIds.mockResolvedValue([]);
  readLatestSessionRuns.mockResolvedValue(new Map());
  findManifestWorkspaceForCloudAgentSession.mockResolvedValue(null);
  findManifestWorkspaceForSession.mockResolvedValue(null);
});

describe('resolveHostedSessionRow', () => {
  it('resolves a personal standalone hosted session from Session Sync', async () => {
    const fake = fakeDb(new Map());
    const resolution = await resolveHostedSessionRow(
      fake.db as never,
      { userId: USER, identity: { sessionId: KILO } },
      readerReturning(live())
    );

    expect(resolution).toMatchObject({
      status: 'resolved',
      organizationId: null,
      lineage: { kind: 'standalone' },
      source: 'session_sync',
      row: {
        session_id: KILO,
        cloud_agent_session_id: CLOUD,
        organization_id: null,
        title: 'Hosted chat',
      },
    });
    // The access decision never consulted cli_sessions_v2; only the cost/title enrichment did.
    expect(fake.selected.filter(name => name === 'cli_sessions_v2')).toHaveLength(1);
  });

  it('resolves an organization session with live membership and its organization tenant', async () => {
    const fake = fakeDb(new Map<unknown, unknown[][]>([[organizations, [[{ id: ORG }]]]]));
    const resolution = await resolveHostedSessionRow(
      fake.db as never,
      {
        userId: USER,
        identity: { cloudAgentSessionId: CLOUD },
        expectedOrganizationId: ORG,
      },
      readerReturning(live({ tenant: { type: 'organization', id: ORG } }))
    );

    expect(resolution).toMatchObject({
      status: 'resolved',
      organizationId: ORG,
      row: { organization_id: ORG, cloud_agent_session_id: CLOUD },
    });
  });

  it('resolves a workspace chat from the manifest with its worktree placement', async () => {
    const fake = fakeDb(
      new Map<unknown, unknown[][]>([
        [
          cloud_agent_worktrees,
          [
            [
              {
                worktree_id: WORKTREE,
                kilo_user_id: USER,
                organization_id: null,
                deletion_started_at: null,
                session_manifest: [
                  {
                    sessionId: KILO,
                    cloudAgentSessionId: CLOUD,
                    createdAt: '2026-01-01T00:00:00.000Z',
                  },
                ],
              },
            ],
          ],
        ],
      ])
    );
    findManifestWorkspaceForCloudAgentSession.mockResolvedValue({
      worktreeId: WORKTREE,
      sessionId: KILO,
      gitUrl: 'https://github.com/o/r',
      gitBranch: 'main',
    });
    const resolution = await resolveHostedSessionRow(
      fake.db as never,
      { userId: USER, identity: { sessionId: KILO } },
      readerReturning(live())
    );

    expect(resolution).toMatchObject({
      status: 'resolved',
      source: 'worktree_manifest',
      lineage: { kind: 'workspace', worktreeId: WORKTREE },
      row: {
        cloud_agent_worktree_id: WORKTREE,
        git_url: 'https://github.com/o/r',
        git_branch: 'main',
      },
    });
  });

  it('resolves a descendant session as a descendant without a hosted row', async () => {
    const fake = fakeDb(new Map());
    const resolution = await resolveHostedSessionRow(
      fake.db as never,
      { userId: USER, identity: { sessionId: CHILD } },
      readerReturning(
        live(
          { sessionID: CHILD, cloudAgentSessionId: null },
          { kind: 'descendant', parentSessionId: KILO }
        )
      )
    );

    expect(resolution).toMatchObject({
      status: 'descendant',
      organizationId: null,
      lineage: { kind: 'descendant', parentSessionId: KILO },
      summary: { sessionID: CHILD, cloudAgentSessionId: null },
    });
  });

  it('reports a local CLI session from its native Session Sync lineage', async () => {
    const fake = fakeDb(new Map());
    const resolution = await resolveHostedSessionRow(
      fake.db as never,
      { userId: USER, identity: { sessionId: KILO } },
      readerReturning(
        live({ cloudAgentSessionId: null }, { kind: 'local_cli', parentSessionId: null })
      )
    );
    expect(resolution).toEqual({ status: 'local_cli', sessionID: KILO });
  });

  it.each([
    [
      'deleted',
      { outcome: 'deleted', sessionID: KILO, tenant: { type: 'user', id: USER }, deletedAt: 5 },
      'deleted',
    ],
    ['wrong tenant', { outcome: 'tenant_mismatch' }, 'wrong_tenant'],
    ['conflicting', { outcome: 'conflict' }, 'conflict'],
    ['revoked', { outcome: 'revoked' }, 'revoked'],
    ['unavailable', { ok: false, status: 503, code: 'http_error' }, 'unavailable'],
  ])('denies %s without reading cli_sessions_v2', async (_label, response, reason) => {
    const fake = fakeDb(new Map());
    const resolution = await resolveHostedSessionRow(
      fake.db as never,
      { userId: USER, identity: { sessionId: KILO } },
      readerReturning(response)
    );
    expect(resolution).toEqual({ status: 'denied', reason });
    expect(fake.selected).not.toContain('cli_sessions_v2');
  });

  it('denies a deleted organization row when the expected organization differs', async () => {
    const fake = fakeDb(new Map());
    const resolution = await resolveHostedSessionRow(
      fake.db as never,
      { userId: USER, identity: { sessionId: KILO }, expectedOrganizationId: OTHER_ORG },
      readerReturning(live({ tenant: { type: 'organization', id: ORG } }))
    );
    expect(resolution).toEqual({ status: 'denied', reason: 'wrong_tenant' });
  });

  it('denies a retiring workspace session', async () => {
    const fake = fakeDb(
      new Map<unknown, unknown[][]>([[cli_session_retirements, [[{ sessionId: KILO }]]]])
    );
    const resolution = await resolveHostedSessionRow(
      fake.db as never,
      { userId: USER, identity: { sessionId: KILO } },
      readerReturning({ outcome: 'absent' })
    );
    expect(resolution).toEqual({ status: 'denied', reason: 'retiring' });
    expect(fake.selected).not.toContain('cli_sessions_v2');
  });

  it('denies an unknown hosted legacy row without independent historical evidence', async () => {
    const legacyView = {
      kiloSessionId: KILO,
      kiloUserId: USER,
      organizationId: null,
      cloudAgentSessionId: CLOUD,
      cloudAgentSessionScopeId: null,
      cloudAgentWorktreeId: null,
      parentSessionId: null,
    };
    const legacyFull = {
      session_id: KILO,
      kilo_user_id: USER,
      organization_id: null,
      cloud_agent_session_id: CLOUD,
    };
    const fake = fakeDb(
      new Map<unknown, unknown[][]>([
        [cli_sessions_v2, [[legacyView], [legacyFull]]],
        [cli_session_retirements, [[]]],
      ])
    );
    const resolution = await resolveHostedSessionRow(
      fake.db as never,
      { userId: USER, identity: { sessionId: KILO } },
      readerReturning({ outcome: 'absent' })
    );
    expect(resolution).toEqual({
      status: 'denied',
      reason: 'unknown_without_historical_evidence',
    });
  });

  it('allows a confirmed historical hosted legacy row only with historical evidence', async () => {
    const legacyView = {
      kiloSessionId: KILO,
      kiloUserId: USER,
      organizationId: null,
      cloudAgentSessionId: CLOUD,
      cloudAgentSessionScopeId: null,
      cloudAgentWorktreeId: null,
      parentSessionId: null,
    };
    const legacyFull = {
      session_id: KILO,
      kilo_user_id: USER,
      organization_id: null,
      cloud_agent_session_id: CLOUD,
    };
    const fake = fakeDb(
      new Map<unknown, unknown[][]>([
        [cli_sessions_v2, [[legacyView], [legacyFull]]],
        [cli_session_retirements, [[]]],
      ])
    );
    const resolution = await resolveHostedSessionRow(
      fake.db as never,
      {
        userId: USER,
        identity: { sessionId: KILO },
        legacyHistoricalEvidence: true,
      },
      readerReturning({ outcome: 'absent' })
    );
    expect(resolution).toMatchObject({
      status: 'fallback',
      basis: 'confirmed_historical',
      organizationId: null,
      row: { session_id: KILO, cloud_agent_session_id: CLOUD },
    });
  });

  it('allows a confirmed local CLI legacy row after an unknown Session Sync answer', async () => {
    const legacyView = {
      kiloSessionId: KILO,
      kiloUserId: USER,
      organizationId: null,
      cloudAgentSessionId: null,
      cloudAgentSessionScopeId: null,
      cloudAgentWorktreeId: null,
      parentSessionId: null,
    };
    const legacyFull = {
      session_id: KILO,
      kilo_user_id: USER,
      organization_id: null,
      cloud_agent_session_id: null,
    };
    const fake = fakeDb(
      new Map<unknown, unknown[][]>([
        [cli_sessions_v2, [[legacyView], [legacyFull]]],
        [cli_session_retirements, [[]]],
      ])
    );
    const resolution = await resolveHostedSessionRow(
      fake.db as never,
      { userId: USER, identity: { sessionId: KILO } },
      readerReturning({ outcome: 'absent' })
    );
    expect(resolution).toEqual({ status: 'local_cli', sessionID: KILO });
  });

  it('keeps readHostedSessionRow returning null for denied and local CLI rows', async () => {
    const fake = fakeDb(new Map());
    await expect(
      readHostedSessionRow(fake.db as never, USER, { sessionId: KILO })
    ).resolves.toBeNull();
  });
});
