import { describe, expect, it, vi } from 'vitest';
import {
  cli_session_retirements,
  cli_sessions_v2,
  cloud_agent_worktrees,
  organizations,
} from '@kilocode/db/schema';

import {
  lookupAdminSessionBinding,
  queryAccessibleCloudAgentSession,
  queryRetiringHostedSession,
  resolveHostedSessionAccess,
  type SessionSyncIdentityReader,
} from './cloud-agent-session-access';

const USER = 'user-1';
const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const KILO = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const CHILD = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
const CLOUD = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_CLOUD = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const WORKTREE = 'worktree_11111111-1111-4111-8111-111111111111';

const summary = (overrides: Record<string, unknown> = {}) => ({
  sessionID: KILO,
  tenant: { type: 'user' as const, id: USER },
  title: 'Chat',
  status: 'idle',
  statusUpdatedAt: null,
  createdAt: 1,
  updatedAt: 2,
  lastActivityAt: 3,
  cloudAgentSessionId: CLOUD,
  createdOnPlatform: 'cloud-agent-web',
  ...overrides,
});

function fakeDb(plan: Map<unknown, unknown[][]>) {
  const tables = new Map<unknown, { name: string; queue: unknown[][] }>();
  const names: Record<string, string> = {
    cli_sessions_v2: 'cli_sessions_v2',
    cloud_agent_worktrees: 'cloud_agent_worktrees',
    cli_session_retirements: 'cli_session_retirements',
    organizations: 'organizations',
  };
  for (const [table, queue] of plan) {
    tables.set(table, { name: names[String(table)] ?? 'unknown', queue: [...queue] });
  }
  const selected: string[] = [];
  const tableName = (table: unknown): string => {
    for (const [name, value] of Object.entries({
      cli_sessions_v2,
      cloud_agent_worktrees,
      cli_session_retirements,
      organizations,
    })) {
      if (value === table) return name;
    }
    return 'unknown';
  };
  const db = {
    select: vi.fn(() => {
      let table: unknown;
      let tableKey = 'unknown';
      const chain: {
        from: (value: unknown) => typeof chain;
        leftJoin: () => typeof chain;
        where: () => typeof chain;
        orderBy: () => typeof chain;
        limit: (count: number) => Promise<unknown[]>;
      } = {
        from: value => {
          table = value;
          tableKey = tableName(value);
          selected.push(tableKey);
          return chain;
        },
        leftJoin: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: async count => {
          const entry = tables.get(table);
          const rows = entry?.queue.shift() ?? [];
          return rows.slice(0, count);
        },
      };
      return chain;
    }),
  };
  return { db, selected };
}

function readerReturning(...responses: unknown[]) {
  const requests: Array<Parameters<SessionSyncIdentityReader>[0]> = [];
  const readSessionSync: SessionSyncIdentityReader = async input => {
    requests.push(input);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    if (response === undefined) return { ok: false, status: null, code: 'transport_error' };
    if (response !== null && typeof response === 'object' && 'ok' in response) {
      return response as Awaited<ReturnType<SessionSyncIdentityReader>>;
    }
    return { ok: true, value: response as never };
  };
  return { readSessionSync, requests };
}

const live = (overrides: Record<string, unknown> = {}, lineage: unknown = { kind: 'hosted' }) => ({
  outcome: 'live',
  summary: summary(overrides),
  lineage,
});

const legacyRow = (overrides: Record<string, unknown> = {}) => ({
  kiloSessionId: KILO,
  kiloUserId: USER,
  organizationId: null,
  cloudAgentSessionId: null,
  cloudAgentSessionScopeId: null,
  cloudAgentWorktreeId: null,
  parentSessionId: null,
  ...overrides,
});

const manifestRow = (overrides: Record<string, unknown> = {}) => ({
  worktree_id: WORKTREE,
  kilo_user_id: USER,
  organization_id: null,
  deletion_started_at: null,
  session_manifest: [
    { sessionId: KILO, cloudAgentSessionId: CLOUD, createdAt: '2026-01-01T00:00:00.000Z' },
  ],
  ...overrides,
});

describe('resolveHostedSessionAccess', () => {
  it('resolves a personal workspace chat from the manifest and matching Session Sync summary', async () => {
    const plan = new Map<unknown, unknown[][]>([[cloud_agent_worktrees, [[manifestRow()]]]]);
    const { db } = fakeDb(plan);
    const { readSessionSync, requests } = readerReturning(live());

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, kiloSessionId: KILO },
      readSessionSync
    );

    expect(result).toMatchObject({
      status: 'resolved',
      source: 'worktree_manifest',
      identity: {
        kiloSessionId: KILO,
        cloudAgentSessionId: CLOUD,
        tenant: { type: 'user', id: USER },
        lineage: { kind: 'workspace', worktreeId: WORKTREE },
      },
    });
    expect(requests).toEqual([{ userID: USER, sessionID: KILO }]);
  });

  it('resolves an organization workspace chat for a live member', async () => {
    const plan = new Map<unknown, unknown[][]>([
      [cloud_agent_worktrees, [[manifestRow({ organization_id: ORG })]]],
      [organizations, [[{ id: ORG }]]],
    ]);
    const { db } = fakeDb(plan);
    const { readSessionSync, requests } = readerReturning(
      live({ tenant: { type: 'organization', id: ORG } })
    );

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, kiloSessionId: KILO, expectedOrganizationId: ORG },
      readSessionSync
    );

    expect(result).toMatchObject({
      status: 'resolved',
      source: 'worktree_manifest',
      identity: { tenant: { type: 'organization', id: ORG } },
    });
    expect(requests).toEqual([
      { userID: USER, sessionID: KILO, tenant: { type: 'organization', id: ORG } },
    ]);
  });

  it('resolves a standalone session from Session Sync without a workspace', async () => {
    const plan = new Map<unknown, unknown[][]>();
    const { db, selected } = fakeDb(plan);
    const { readSessionSync } = readerReturning(live());

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, cloudAgentSessionId: CLOUD },
      readSessionSync
    );

    expect(result).toMatchObject({
      status: 'resolved',
      source: 'session_sync',
      identity: {
        kiloSessionId: KILO,
        cloudAgentSessionId: CLOUD,
        lineage: { kind: 'standalone' },
      },
    });
    expect(selected).not.toContain('cli_sessions_v2');
  });

  it('resolves a standalone organization session after checking live membership', async () => {
    const plan = new Map<unknown, unknown[][]>([[organizations, [[{ id: ORG }]]]]);
    const { db } = fakeDb(plan);
    const { readSessionSync } = readerReturning(
      live({ tenant: { type: 'organization', id: ORG } })
    );

    const result = await resolveHostedSessionAccess(
      db as never,
      {
        kiloUserId: USER,
        cloudAgentSessionId: CLOUD,
        expectedOrganizationId: ORG,
      },
      readSessionSync
    );

    expect(result).toMatchObject({
      status: 'resolved',
      identity: { tenant: { type: 'organization', id: ORG } },
    });
  });

  it('resolves a descendant session from Session Sync native lineage', async () => {
    const plan = new Map<unknown, unknown[][]>();
    const { db, selected } = fakeDb(plan);
    const { readSessionSync } = readerReturning(
      live(
        { sessionID: CHILD, cloudAgentSessionId: null },
        { kind: 'descendant', parentSessionId: KILO }
      )
    );

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, kiloSessionId: CHILD },
      readSessionSync
    );

    expect(result).toMatchObject({
      status: 'resolved',
      source: 'session_sync',
      identity: {
        kiloSessionId: CHILD,
        cloudAgentSessionId: null,
        lineage: { kind: 'descendant', parentSessionId: KILO },
      },
    });
    expect(selected).not.toContain('cli_sessions_v2');
  });

  it.each([
    [
      'deleted',
      { outcome: 'deleted', sessionID: KILO, tenant: { type: 'user', id: USER }, deletedAt: 5 },
      'deleted',
    ],
    ['wrong tenant', { outcome: 'tenant_mismatch' }, 'wrong_tenant'],
    ['revoked', { outcome: 'revoked' }, 'revoked'],
    ['conflicting', { outcome: 'conflict' }, 'conflict'],
    ['unavailable', { ok: false, status: null, code: 'transport_error' }, 'unavailable'],
  ])('fails closed without reading legacy on %s', async (_label, response, reason) => {
    const { db, selected } = fakeDb(new Map());
    const { readSessionSync } = readerReturning(response);

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, kiloSessionId: KILO },
      readSessionSync
    );

    expect(result).toEqual({ status: 'denied', reason });
    expect(selected).not.toContain('cli_sessions_v2');
  });

  it('fails closed when Session Sync throws or returns a contract failure', async () => {
    const { db, selected } = fakeDb(new Map());
    const { readSessionSync } = readerReturning(new Error('offline'));
    await expect(
      resolveHostedSessionAccess(
        db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'unavailable' });
    expect(selected).not.toContain('cli_sessions_v2');
  });

  it('fails closed on a conflicting workspace manifest and summary pairing', async () => {
    const plan = new Map<unknown, unknown[][]>([[cloud_agent_worktrees, [[manifestRow()]]]]);
    const { db } = fakeDb(plan);
    const { readSessionSync } = readerReturning(live({ cloudAgentSessionId: OTHER_CLOUD }));

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, kiloSessionId: KILO },
      readSessionSync
    );

    expect(result).toEqual({ status: 'denied', reason: 'conflict' });
  });

  it('fails closed on a deleting workspace or a retirement ledger row', async () => {
    const deleting = fakeDb(
      new Map<unknown, unknown[][]>([
        [cloud_agent_worktrees, [[], [manifestRow({ deletion_started_at: '2026-01-01' })]]],
      ])
    );
    const { readSessionSync } = readerReturning({ outcome: 'absent' });
    await expect(
      resolveHostedSessionAccess(
        deleting.db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'retiring' });
    expect(deleting.selected).not.toContain('cli_sessions_v2');

    const retired = fakeDb(
      new Map<unknown, unknown[][]>([[cli_session_retirements, [[{ sessionId: KILO }]]]])
    );
    await expect(
      resolveHostedSessionAccess(
        retired.db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'retiring' });
    expect(retired.selected).not.toContain('cli_sessions_v2');
  });

  it('denies a revoked organization membership without legacy fallback', async () => {
    const { db, selected } = fakeDb(new Map());
    const { readSessionSync } = readerReturning(
      live({ tenant: { type: 'organization', id: ORG } })
    );

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, cloudAgentSessionId: CLOUD },
      readSessionSync
    );

    expect(result).toEqual({ status: 'denied', reason: 'revoked' });
    expect(selected).not.toContain('cli_sessions_v2');
  });

  it('allows a confirmed local CLI legacy row after an unknown Session Sync result', async () => {
    const plan = new Map<unknown, unknown[][]>([
      [cli_sessions_v2, [[legacyRow()]]],
      [cli_session_retirements, [[]]],
    ]);
    const { db } = fakeDb(plan);
    const { readSessionSync } = readerReturning({ outcome: 'absent' });

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, kiloSessionId: KILO },
      readSessionSync
    );

    expect(result).toEqual({
      status: 'fallback',
      basis: 'confirmed_local_cli',
      source: 'cli_sessions_v2',
      session: { kiloSessionId: KILO, organizationId: null, cloudAgentSessionScopeId: null },
    });
  });

  it('requires independent historical evidence for an unknown hosted legacy row', async () => {
    const plan = () =>
      new Map<unknown, unknown[][]>([
        [cli_sessions_v2, [[legacyRow({ cloudAgentSessionId: CLOUD })]]],
        [cli_session_retirements, [[]]],
      ]);
    const { readSessionSync } = readerReturning({ outcome: 'absent' }, { outcome: 'absent' });

    const withoutEvidence = fakeDb(plan());
    await expect(
      resolveHostedSessionAccess(
        withoutEvidence.db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'unknown_without_historical_evidence' });

    const withEvidence = fakeDb(plan());
    await expect(
      resolveHostedSessionAccess(
        withEvidence.db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync,
        { legacyHistoricalEvidence: true }
      )
    ).resolves.toMatchObject({
      status: 'fallback',
      basis: 'confirmed_historical',
      source: 'cli_sessions_v2',
    });
  });

  it('fails closed when a matching legacy session is retired or belongs to another creator', async () => {
    const retired = fakeDb(
      new Map<unknown, unknown[][]>([
        [cli_sessions_v2, [[legacyRow({ cloudAgentSessionId: CLOUD })]]],
        [cli_session_retirements, [[{ sessionId: KILO }]]],
      ])
    );
    const { readSessionSync } = readerReturning({ outcome: 'absent' });
    await expect(
      resolveHostedSessionAccess(
        retired.db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync,
        { legacyHistoricalEvidence: true }
      )
    ).resolves.toEqual({ status: 'denied', reason: 'retiring' });

    const foreign = fakeDb(new Map<unknown, unknown[][]>());
    const foreignReader = readerReturning({ outcome: 'absent' });
    await expect(
      resolveHostedSessionAccess(
        foreign.db as never,
        { kiloUserId: USER, kiloSessionId: 'ses_cccccccccccccccccccccccccc' },
        foreignReader.readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'unknown_without_historical_evidence' });
    expect(foreign.selected).toContain('cli_sessions_v2');
  });

  it('treats a mismatched summary tenant as wrong tenant', async () => {
    const { db } = fakeDb(new Map());
    const { readSessionSync } = readerReturning(
      live({ tenant: { type: 'organization', id: ORG } })
    );

    const result = await resolveHostedSessionAccess(
      db as never,
      { kiloUserId: USER, cloudAgentSessionId: CLOUD, expectedOrganizationId: OTHER_ORG },
      readSessionSync
    );

    expect(result).toEqual({ status: 'denied', reason: 'wrong_tenant' });
  });

  it('fails closed when Session Sync is unavailable even for a manifest chat', async () => {
    const plan = new Map<unknown, unknown[][]>([[cloud_agent_worktrees, [[manifestRow()]]]]);
    const { db } = fakeDb(plan);
    const { readSessionSync } = readerReturning({ ok: false, status: 503, code: 'http_error' });

    await expect(
      resolveHostedSessionAccess(
        db as never,
        { kiloUserId: USER, kiloSessionId: KILO },
        readSessionSync
      )
    ).resolves.toEqual({ status: 'denied', reason: 'unavailable' });
  });
});

describe('queryRetiringHostedSession', () => {
  it('reports a retirement row or a deleting workspace that still names the session', async () => {
    const retirement = fakeDb(
      new Map<unknown, unknown[][]>([[cli_session_retirements, [[{ sessionId: KILO }]]]])
    );
    await expect(
      queryRetiringHostedSession(retirement.db as never, {
        kiloUserId: USER,
        kiloSessionId: KILO,
        organizationId: null,
      })
    ).resolves.toBe(true);

    const workspace = fakeDb(
      new Map<unknown, unknown[][]>([
        [cli_session_retirements, [[]]],
        [cloud_agent_worktrees, [[manifestRow({ deletion_started_at: '2026-01-01' })]]],
      ])
    );
    await expect(
      queryRetiringHostedSession(workspace.db as never, {
        kiloUserId: USER,
        kiloSessionId: KILO,
        organizationId: null,
      })
    ).resolves.toBe(true);
  });
});

describe('queryAccessibleCloudAgentSession retirement guard', () => {
  it('does not fall back to cli_sessions_v2 for a deleting workspace session', async () => {
    const fake = fakeDb(
      new Map<unknown, unknown[][]>([
        [cloud_agent_worktrees, [[], [manifestRow({ deletion_started_at: '2026-01-01' })]]],
      ])
    );
    await expect(
      queryAccessibleCloudAgentSession(fake.db as never, {
        kiloUserId: USER,
        cloudAgentSessionId: CLOUD,
        expectedOrganizationId: null,
      })
    ).resolves.toBeNull();
    expect(fake.selected).not.toContain('cli_sessions_v2');
  });
});

const adminRow = (overrides: Record<string, unknown> = {}) => ({
  worktreeId: WORKTREE,
  creatorUserId: USER,
  organizationId: null,
  deletionStartedAt: null,
  deletionCompletedAt: null,
  sessionManifest: [
    { sessionId: KILO, cloudAgentSessionId: CLOUD, createdAt: '2026-01-01T00:00:00.000Z' },
  ],
  ...overrides,
});

describe('lookupAdminSessionBinding', () => {
  it('resolves the creator and tenant from a single session id only', async () => {
    const fake = fakeDb(
      new Map<unknown, unknown[][]>([
        [cloud_agent_worktrees, [[adminRow({ organizationId: ORG })]]],
      ])
    );
    await expect(
      lookupAdminSessionBinding(fake.db as never, { kiloSessionId: KILO })
    ).resolves.toEqual({
      status: 'bound',
      creatorUserId: USER,
      organizationId: ORG,
      worktreeId: WORKTREE,
      kiloSessionId: KILO,
      cloudAgentSessionId: CLOUD,
    });
  });

  it('resolves from the Cloud Agent id and detects a contradictory pair or retiring workspace', async () => {
    const byCloud = fakeDb(
      new Map<unknown, unknown[][]>([[cloud_agent_worktrees, [[adminRow()]]]])
    );
    await expect(
      lookupAdminSessionBinding(byCloud.db as never, { cloudAgentSessionId: CLOUD })
    ).resolves.toMatchObject({ status: 'bound', kiloSessionId: KILO });

    const conflict = fakeDb(
      new Map<unknown, unknown[][]>([[cloud_agent_worktrees, [[adminRow()]]]])
    );
    await expect(
      lookupAdminSessionBinding(conflict.db as never, {
        kiloSessionId: KILO,
        cloudAgentSessionId: OTHER_CLOUD,
      })
    ).resolves.toEqual({ status: 'conflict' });

    const retiring = fakeDb(
      new Map<unknown, unknown[][]>([
        [cloud_agent_worktrees, [[adminRow({ deletionStartedAt: '2026-01-01' })]]],
      ])
    );
    await expect(
      lookupAdminSessionBinding(retiring.db as never, { kiloSessionId: KILO })
    ).resolves.toEqual({ status: 'retiring' });
  });

  it('returns none without a durable binding and conflict for multiple claiming workspaces', async () => {
    const none = fakeDb(new Map());
    await expect(
      lookupAdminSessionBinding(none.db as never, { kiloSessionId: KILO })
    ).resolves.toEqual({ status: 'none' });

    const duplicate = fakeDb(
      new Map<unknown, unknown[][]>([[cloud_agent_worktrees, [[adminRow(), adminRow()]]]])
    );
    await expect(
      lookupAdminSessionBinding(duplicate.db as never, { kiloSessionId: KILO })
    ).resolves.toEqual({ status: 'conflict' });
  });
});
