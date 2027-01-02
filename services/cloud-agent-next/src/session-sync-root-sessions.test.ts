import { encodeCloudAgentRootSessionsCursor } from '@kilocode/session-ingest-contracts';
import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const pgResults = vi.hoisted(() => ({ rows: [] as unknown[][], error: null as Error | null }));
const pgConditions = vi.hoisted(() => ({
  values: [] as unknown[],
  joins: [] as unknown[],
  joinTables: [] as unknown[],
  orders: [] as unknown[][],
  limits: [] as unknown[],
}));
const warn = vi.hoisted(() => vi.fn());
const summaries = vi.hoisted(() => ({
  value: [] as unknown[],
  nextCursor: null as string | null,
  responses: null as Array<{ summaries: unknown[]; nextCursor: string | null }> | null,
  fail: false,
  requests: [] as Array<Record<string, unknown>>,
  deniedOrganizations: [] as string[],
}));

vi.mock('./db/pg.js', () => ({
  getPgDb: () => ({
    select: () => {
      if (pgResults.error !== null) throw pgResults.error;
      const rows = pgResults.rows.shift() ?? [];
      const chain: Record<string, unknown> = {
        from: () => chain,
        leftJoin: (table?: unknown, condition?: unknown) => {
          pgConditions.joinTables.push(table);
          if (condition !== undefined) pgConditions.joins.push(condition);
          return chain;
        },
        innerJoin: (table: unknown, condition: unknown) => {
          pgConditions.joinTables.push(table);
          pgConditions.joins.push(condition);
          return chain;
        },
        where: (condition?: unknown) => {
          pgConditions.values.push(condition);
          return chain;
        },
        orderBy: (...args: unknown[]) => {
          pgConditions.orders.push(args);
          return chain;
        },
        limit: async (value: unknown) => {
          pgConditions.limits.push(value);
          return rows;
        },
        then: (resolve: (value: unknown) => unknown) => resolve(rows),
      };
      return chain;
    },
  }),
}));

vi.mock('@kilocode/worker-utils/sts-sender', () => ({
  readStsToken: async () => ({ kind: 'token', token: 'summary-token' }),
}));

vi.mock('@kilocode/worker-utils/session-sync-internal-client', () => ({
  createSessionSyncInternalClient: () => ({
    listSessionSummaries: async (_userID: string, request: Record<string, unknown>) => {
      summaries.requests.push(request);
      const tenant = request.tenant as { type: string; id: string };
      if (tenant.type === 'organization' && summaries.deniedOrganizations.includes(tenant.id)) {
        return { ok: false, code: 'organization_access_denied' };
      }
      if (summaries.responses !== null) {
        return {
          ok: true,
          value: summaries.responses.shift() ?? { summaries: [], nextCursor: null },
        };
      }
      return summaries.fail
        ? { ok: false, code: 'transport_error' }
        : {
            ok: true,
            value: { summaries: summaries.value, nextCursor: summaries.nextCursor },
          };
    },
  }),
}));

vi.mock('./logger.js', () => ({
  logger: {
    withFields: (fields: unknown) => ({
      warn: (message: string) => warn({ fields, message }),
      error: (message: string) => warn({ fields, message }),
    }),
  },
}));

import { listHostedRootSessions } from './session-sync-root-sessions.js';

function sqlParams(condition: SQL): unknown[] {
  return new PgDialect()
    .sqlToQuery(condition)
    .params.flatMap(value => (Array.isArray(value) ? value : [value]));
}

const env = {
  SESSION_SYNC: { fetch: async () => Response.json({}) },
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
  STS: { mintTokens: async () => ({ status: 'unavailable' }) },
  HYPERDRIVE: { connectionString: 'postgres://fixture' },
} as never;

const USER_ID = 'user-1';
const SESSION_ID = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const CLOUD_ID = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function summary() {
  return {
    sessionID: SESSION_ID,
    tenant: { type: 'user', id: USER_ID },
    title: 'Hosted chat',
    status: 'idle',
    statusUpdatedAt: null,
    createdAt: 1,
    updatedAt: 2,
    lastActivityAt: 2,
    cloudAgentSessionId: CLOUD_ID,
    createdOnPlatform: 'cloud-agent-web',
  };
}

beforeEach(() => {
  pgResults.rows = [];
  pgResults.error = null;
  pgConditions.values = [];
  pgConditions.joins = [];
  pgConditions.joinTables = [];
  pgConditions.orders = [];
  pgConditions.limits = [];
  warn.mockReset();
  summaries.value = [summary()];
  summaries.nextCursor = null;
  summaries.responses = null;
  summaries.fail = false;
  summaries.requests = [];
  summaries.deniedOrganizations = [];
});

describe('listHostedRootSessions discovery', () => {
  it('reads the personal index only when no organization is bound', async () => {
    pgResults.rows = [[], []];

    await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 100,
    });

    expect(summaries.requests).toEqual([
      {
        version: 1,
        tenant: { type: 'user', id: USER_ID },
        cloudAgentOnly: true,
        limit: 200,
      },
    ]);
  });

  it('reads only the bound organization index, never the personal one', async () => {
    const ORG_ID = '11111111-1111-4111-8111-111111111111';
    pgResults.rows = [[], []];

    await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: ORG_ID,
      limit: 100,
    });

    expect(summaries.requests).toEqual([
      {
        version: 1,
        tenant: { type: 'organization', id: ORG_ID },
        cloudAgentOnly: true,
        limit: 200,
      },
    ]);
  });

  it('requires live organization membership on bound organization queries', async () => {
    const ORG_ID = '11111111-1111-4111-8111-111111111111';
    pgResults.rows = [[], []];

    await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: ORG_ID,
      limit: 100,
    });

    expect(pgConditions.values).toHaveLength(2);
    for (const condition of pgConditions.values) {
      if (!(condition instanceof SQL)) throw new Error('Expected a SQL condition');
      const rendered = new PgDialect().sqlToQuery(condition).sql;
      expect(rendered).toContain('"organization_id" = ');
      expect(rendered).toContain('active_member_membership');
      expect(rendered).toContain('active_parent_membership');
      expect(rendered).toContain('"deleted_at" is null');
      const query = new PgDialect().sqlToQuery(condition);
      expect(query.params).toContain(ORG_ID);
      expect(query.params).toContain(USER_ID);
    }
  });

  it('skips an inherited organization tenant Session Sync refuses and keeps the personal list', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    pgResults.rows = [[{ id: organizationId }], [], []];
    summaries.deniedOrganizations = [organizationId];

    const page = await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: undefined,
      limit: 100,
    });

    // The refused tenant is skipped with a fixed reason instead of failing the whole page.
    expect(page?.items.map(item => item.kiloSessionId)).toEqual([SESSION_ID]);
    expect(summaries.requests.map(request => (request.tenant as { type: string }).type)).toEqual([
      'user',
      'organization',
    ]);
    const logged = warn.mock.calls.map(call => JSON.stringify(call[0])).join('\n');
    expect(logged).toContain('organization_access_denied');
    expect(logged).not.toContain(organizationId);
  });

  it('stops at the row cap when every tenant fits on one page', async () => {
    const organizationIds = Array.from({ length: 30 }, () => crypto.randomUUID());
    pgResults.rows = [organizationIds.map(id => ({ id })), [], []];
    summaries.value = Array.from({ length: 200 }, (_, index) => ({
      ...summary(),
      sessionID: `ses_${String(index).padStart(26, '0')}`,
    }));

    await listHostedRootSessions(env, undefined, { userId: USER_ID, organizationId: undefined });

    expect(summaries.requests).toHaveLength(10);
  });

  it('asks the workspace registry only for the listed sessions', async () => {
    pgResults.rows = [
      [
        {
          cloudAgentSessionId: CLOUD_ID,
          worktreeId: 'worktree_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          gitUrl: 'https://github.com/o/r',
          gitBranch: 'main',
        },
      ],
      [],
    ];

    const page = await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
    });

    expect(page?.items[0]).toMatchObject({
      workspaceId: 'worktree_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      gitBranch: 'main',
    });
    const [placementJoinTable] = pgConditions.joinTables;
    const [placementJoin] = pgConditions.joins;
    if (!(placementJoinTable instanceof SQL)) throw new Error('Expected a manifest join table');
    if (!(placementJoin instanceof SQL)) throw new Error('Expected a manifest join condition');
    const joinTable = new PgDialect().sqlToQuery(placementJoinTable);
    expect(joinTable.sql).toContain('unnest');
    expect(joinTable.sql).toContain('::jsonb[]');
    expect(sqlParams(placementJoinTable)).toContain(CLOUD_ID);
    const joinCondition = new PgDialect().sqlToQuery(placementJoin);
    expect(joinCondition.sql).toContain('@>');
  });

  it('drops an unsafe repository URL and an invalid branch from the retired row', async () => {
    pgResults.rows = [
      [],
      [
        {
          sessionId: SESSION_ID,
          profileId: 'profile-1',
          gitUrl: 'javascript:alert(1)',
          gitBranch: 'bad\u0001branch',
        },
      ],
    ];

    const page = await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 100,
    });

    expect(page?.items).toHaveLength(1);
    expect(page?.items[0]).toMatchObject({
      gitUrl: null,
      gitBranch: null,
      profileId: 'profile-1',
    });
  });

  it('answers unavailable and logs a fixed reason when discovery fails', async () => {
    pgResults.error = new Error(`password=secret user=${USER_ID}`);

    await expect(
      listHostedRootSessions(env, undefined, {
        userId: USER_ID,
        organizationId: null,
        limit: 100,
      })
    ).resolves.toBeNull();

    const logged = warn.mock.calls.map(call => JSON.stringify(call[0])).join('\n');
    expect(logged).toContain('discovery_failed');
    expect(logged).not.toContain(USER_ID);
    expect(logged).not.toContain('password');
  });

  it('uses full Session Sync pages even when no cursor, start, or workspace filter is present', async () => {
    pgResults.rows = [[], []];

    await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 25,
    });

    expect(summaries.requests[0]?.limit).toBe(200);
  });

  it('uses full Session Sync pages when a cursor, start, or workspace filter is present', async () => {
    for (const params of [
      {
        cursor: encodeCloudAgentRootSessionsCursor({
          updatedAt: new Date(2).toISOString(),
          sessionId: SESSION_ID,
        }),
      },
      { start: 1 },
      { workspaceId: 'worktree_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    ]) {
      summaries.requests = [];
      pgResults.rows = [[], []];
      await listHostedRootSessions(env, undefined, {
        userId: USER_ID,
        organizationId: null,
        limit: 25,
        ...params,
      });
      expect(summaries.requests[0]?.limit).toBe(200);
    }
  });

  it('filters cursor and start rows as pages arrive and keeps paging past limit + 1 eligible rows', async () => {
    const cursorId = 'ses_cccccccccccccccccccccccccc';
    const cursor = encodeCloudAgentRootSessionsCursor({
      updatedAt: new Date(9_000).toISOString(),
      sessionId: cursorId,
    });
    const eligibleOlderTime = 'ses_aa000000000000000000000000';
    const eligibleSameTime = 'ses_00000000000000000000000000';
    const withId = (sessionID: string, updatedAt: number) => ({
      ...summary(),
      sessionID,
      cloudAgentSessionId: sessionID,
      updatedAt,
    });
    summaries.responses = [
      {
        summaries: [
          withId('ses_bbbbbbbbbbbbbbbbbbbbbbbbbb', 9_500),
          withId('ses_cccccccccccccccccccccccccc', 1_000),
          withId('ses_dddddddddddddddddddddddddd', 9_000),
          withId(eligibleOlderTime, 4_000),
          withId('ses_eeeeeeeeeeeeeeeeeeeeeeeeee', 3_000),
        ],
        nextCursor: 'page-2',
      },
      {
        summaries: [withId(eligibleSameTime, 9_000), withId('ses_ffffffffffffffffffffffff', 1_000)],
        nextCursor: null,
      },
    ];
    pgResults.rows = [[], []];

    const page = await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 1,
      cursor,
      start: 2_000,
    });

    expect(summaries.requests).toHaveLength(2);
    expect(page?.items.map(item => item.kiloSessionId)).toEqual([eligibleSameTime]);
    const [placementJoinTable] = pgConditions.joinTables;
    if (!(placementJoinTable instanceof SQL)) throw new Error('Expected a manifest join table');
    const params = sqlParams(placementJoinTable);
    expect(params).toContain(eligibleOlderTime);
    expect(params).toContain(eligibleSameTime);
    expect(params).not.toContain('ses_bbbbbbbbbbbbbbbbbbbbbbbbbb');
    expect(params).not.toContain('ses_cccccccccccccccccccccccccc');
    expect(params).not.toContain('ses_dddddddddddddddddddddddddd');
    expect(params).not.toContain('ses_eeeeeeeeeeeeeeeeeeeeeeeeee');
  });

  it('keeps paging past summaries without a cloud agent id instead of ending early', async () => {
    summaries.responses = [
      {
        summaries: [
          {
            ...summary(),
            sessionID: 'ses_00000000000000000000000001',
            cloudAgentSessionId: null,
            updatedAt: 50,
          },
          {
            ...summary(),
            sessionID: 'ses_00000000000000000000000002',
            cloudAgentSessionId: null,
            updatedAt: 40,
          },
        ],
        nextCursor: 'page-2',
      },
      {
        summaries: [
          {
            ...summary(),
            sessionID: 'ses_00000000000000000000000003',
            cloudAgentSessionId: 'agent-3',
            updatedAt: 30,
          },
          {
            ...summary(),
            sessionID: 'ses_00000000000000000000000004',
            cloudAgentSessionId: 'agent-4',
            updatedAt: 20,
          },
        ],
        nextCursor: 'page-3',
      },
      { summaries: [], nextCursor: null },
    ];
    pgResults.rows = [[], []];

    const page = await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 1,
    });

    expect(summaries.requests).toHaveLength(3);
    expect(page?.items.map(item => item.kiloSessionId)).toEqual(['ses_00000000000000000000000003']);
    expect(page?.nextCursor).not.toBeNull();
  });

  it('stops paging tenants full of summaries without a cloud agent id at the row cap', async () => {
    summaries.responses = Array.from({ length: 10 }, (_, pageIndex) => ({
      summaries: Array.from({ length: 200 }, (_, rowIndex) => ({
        ...summary(),
        sessionID: `ses_${String(pageIndex * 200 + rowIndex).padStart(26, '0')}`,
        cloudAgentSessionId: null,
        updatedAt: 100,
      })),
      nextCursor: `page-${pageIndex + 1}`,
    }));
    pgResults.rows = [[], []];

    const page = await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 1,
    });

    expect(summaries.requests).toHaveLength(10);
    expect(page?.items).toEqual([]);
    expect(page?.nextCursor).toBeNull();
    const logged = warn.mock.calls.map(call => JSON.stringify(call[0])).join('\n');
    expect(logged).toContain('row_cap');
  });

  it('trims merged summaries to limit + 1 before placement lookup when no workspace filter is set', async () => {
    summaries.value = [
      {
        ...summary(),
        sessionID: 'ses_00000000000000000000000001',
        cloudAgentSessionId: 'agent-1',
        updatedAt: 100,
      },
      {
        ...summary(),
        sessionID: 'ses_00000000000000000000000002',
        cloudAgentSessionId: 'agent-2',
        updatedAt: 90,
      },
      {
        ...summary(),
        sessionID: 'ses_00000000000000000000000003',
        cloudAgentSessionId: 'agent-3',
        updatedAt: 80,
      },
      {
        ...summary(),
        sessionID: 'ses_00000000000000000000000004',
        cloudAgentSessionId: 'agent-4',
        updatedAt: 70,
      },
    ];
    pgResults.rows = [[], []];

    await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 2,
    });

    const [placementJoinTable] = pgConditions.joinTables;
    if (!(placementJoinTable instanceof SQL)) throw new Error('Expected a manifest join table');
    const params = sqlParams(placementJoinTable);
    expect(params).toContain('agent-1');
    expect(params).toContain('agent-2');
    expect(params).toContain('agent-3');
    expect(params).not.toContain('agent-4');
    expect(pgConditions.limits).toEqual([3]);
  });

  it('pushes legacy cursor, start, workspace, order, and limit predicates into PostgreSQL', async () => {
    const workspaceId = 'worktree_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const cursor = {
      updatedAt: new Date(4_000).toISOString(),
      sessionId: 'ses_00000000000000000000000000',
    };
    pgResults.rows = [[], []];

    await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 5,
      workspaceId,
      start: 0,
      cursor: encodeCloudAgentRootSessionsCursor(cursor),
    });

    const legacyCondition = pgConditions.values.find(
      condition =>
        condition instanceof SQL &&
        new PgDialect().sqlToQuery(condition).sql.includes('"parent_session_id" is null')
    );
    if (!(legacyCondition instanceof SQL)) throw new Error('Expected a legacy root predicate');
    const legacyQuery = new PgDialect().sqlToQuery(legacyCondition);
    expect(legacyQuery.sql).toContain('"cloud_agent_worktree_id" = ');
    expect(legacyQuery.sql).toContain('"updated_at" >= ');
    expect(legacyQuery.sql).toContain(
      `date_trunc('milliseconds', "cli_sessions_v2"."updated_at" AT TIME ZONE 'UTC') <= (`
    );
    expect(legacyQuery.sql).toContain(
      `date_trunc('milliseconds', "cli_sessions_v2"."updated_at" AT TIME ZONE 'UTC') < (`
    );
    expect(legacyQuery.sql).toContain(`::timestamptz AT TIME ZONE 'UTC')`);
    expect(legacyQuery.sql).toContain('"session_id" < ');
    const legacyParams = sqlParams(legacyCondition);
    expect(legacyParams).toContain(workspaceId);
    expect(legacyParams).toContain(new Date(0).toISOString());
    expect(legacyParams).toContain(cursor.updatedAt);
    expect(legacyParams).toContain(cursor.sessionId);
    expect(pgConditions.limits).toContain(6);
    const legacyOrder = pgConditions.orders.find(args =>
      args.some(
        arg => arg instanceof SQL && new PgDialect().sqlToQuery(arg).sql.includes('updated_at')
      )
    );
    expect(legacyOrder).toHaveLength(2);
    const legacyOrderSql = legacyOrder?.map(arg => {
      if (!(arg instanceof SQL)) throw new Error('Expected a SQL ordering expression');
      return new PgDialect().sqlToQuery(arg).sql;
    });
    expect(legacyOrderSql?.[0]).toMatch(
      /date_trunc\('milliseconds',\s+"cli_sessions_v2"\."updated_at"\s+AT\s+TIME\s+ZONE\s+'UTC'\)\s+desc/i
    );
    expect(legacyOrderSql?.[1]).toMatch(/"session_id"\s+desc/i);

    const placementCondition = pgConditions.values.find(condition => {
      if (!(condition instanceof SQL)) return false;
      const sql = new PgDialect().sqlToQuery(condition).sql;
      return (
        sql.includes('"worktree_id" = ') &&
        !sql.includes('cli_sessions_v2') &&
        sqlParams(condition).includes(workspaceId)
      );
    });
    if (!(placementCondition instanceof SQL)) throw new Error('Expected a workspace filter');
    expect(new PgDialect().sqlToQuery(placementCondition).sql).toContain(
      '"deletion_started_at" is null'
    );
  });

  it('ignores non-bindable summary ids in the manifest containment probe', async () => {
    const valid = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    summaries.value = [
      {
        ...summary(),
        sessionID: 'ses_00000000000000000000000001',
        cloudAgentSessionId: valid,
        updatedAt: 3,
      },
      {
        ...summary(),
        sessionID: 'ses_00000000000000000000000002',
        cloudAgentSessionId: 'bad\0id',
        updatedAt: 2,
      },
      {
        ...summary(),
        sessionID: 'ses_00000000000000000000000003',
        cloudAgentSessionId: 'bad\ud800id',
        updatedAt: 1,
      },
    ];
    pgResults.rows = [[], []];

    const page = await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 10,
    });

    const [placementJoinTable] = pgConditions.joinTables;
    if (!(placementJoinTable instanceof SQL)) throw new Error('Expected a manifest join table');
    const params = sqlParams(placementJoinTable);
    expect(params).toContain(valid);
    expect(params).not.toContain('bad\0id');
    expect(params).not.toContain('bad\ud800id');
    expect(page?.items.map(item => item.kiloSessionId)).toEqual([
      'ses_00000000000000000000000001',
      'ses_00000000000000000000000002',
      'ses_00000000000000000000000003',
    ]);
  });

  it('lists a pre-manifest legacy root that Session Sync has not adopted', async () => {
    const legacySession = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const legacyCloud = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    pgResults.rows = [
      [],
      [
        {
          sessionId: legacySession,
          cloudAgentSessionId: legacyCloud,
          worktreeId: null,
          organizationId: null,
          title: 'Pre-manifest chat',
          profileId: 'profile-2',
          gitUrl: 'https://github.com/o/r',
          gitBranch: 'feature/legacy',
          createdOnPlatform: 'cloud-agent-web',
          createdAt: new Date(1_000).toISOString(),
          updatedAt: new Date(3_000).toISOString(),
        },
      ],
    ];

    const page = await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 100,
    });

    expect(page?.items).toHaveLength(2);
    expect(page?.items.map(item => item.kiloSessionId)).toEqual([legacySession, SESSION_ID]);
    expect(page?.items[0]).toMatchObject({
      cloudAgentSessionId: legacyCloud,
      title: 'Pre-manifest chat',
      gitBranch: 'feature/legacy',
      profileId: 'profile-2',
      updated: 3_000,
    });
  });

  it('keeps the Session Sync identity for a legacy root both sources know', async () => {
    pgResults.rows = [
      [],
      [
        {
          sessionId: SESSION_ID,
          cloudAgentSessionId: CLOUD_ID,
          worktreeId: null,
          organizationId: null,
          title: 'Retired title',
          profileId: 'profile-1',
          gitUrl: null,
          gitBranch: null,
          createdOnPlatform: 'cli',
          createdAt: new Date(1).toISOString(),
          updatedAt: new Date(2).toISOString(),
        },
      ],
    ];

    const page = await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 100,
    });

    expect(page?.items).toHaveLength(1);
    expect(page?.items[0]).toMatchObject({
      kiloSessionId: SESSION_ID,
      title: 'Hosted chat',
      profileId: 'profile-1',
      updated: 2,
    });
  });

  it('guards a workspace-attached legacy root with the live workspace and keeps a standalone root', async () => {
    summaries.value = [];
    const attached = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    const standalone = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    // No summary is listed, so only the legacy roots are read.
    pgResults.rows = [
      [
        {
          sessionId: attached,
          cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          worktreeId: 'worktree_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          organizationId: null,
          title: 'Attached root',
          profileId: null,
          gitUrl: null,
          gitBranch: null,
          createdOnPlatform: 'cloud-agent-web',
          createdAt: new Date(1_000).toISOString(),
          updatedAt: new Date(2_000).toISOString(),
        },
        {
          sessionId: standalone,
          cloudAgentSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          worktreeId: null,
          organizationId: null,
          title: 'Standalone root',
          profileId: null,
          gitUrl: null,
          gitBranch: null,
          createdOnPlatform: 'cloud-agent-web',
          createdAt: new Date(1_000).toISOString(),
          updatedAt: new Date(3_000).toISOString(),
        },
      ],
    ];

    const page = await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 100,
    });

    // A root attached to a workspace is read through the joined workspace row; a root with no
    // workspace attachment stays visible without one.
    expect(page?.items.map(item => item.kiloSessionId)).toEqual([standalone, attached]);
    const legacyCondition = pgConditions.values.find(
      condition =>
        condition instanceof SQL &&
        new PgDialect().sqlToQuery(condition).sql.includes('"cloud_agent_worktree_id" is null')
    );
    if (!(legacyCondition instanceof SQL)) throw new Error('Expected a legacy root predicate');
    const rendered = new PgDialect().sqlToQuery(legacyCondition).sql;
    expect(rendered).toContain('"deletion_started_at" is null');
    expect(rendered).toContain('"deletion_completed_at" is null');
    expect(rendered).toContain('"cloud_agent_worktree_id" is null');
    expect(rendered).toContain('"cloud_agent_worktrees"."worktree_id" is not null');

    const legacyJoin = pgConditions.joins.find(
      join =>
        join instanceof SQL &&
        new PgDialect().sqlToQuery(join).sql.includes('cloud_agent_worktrees')
    );
    if (!(legacyJoin instanceof SQL)) throw new Error('Expected a workspace join predicate');
    const joined = new PgDialect().sqlToQuery(legacyJoin).sql;
    expect(joined).toContain('"kilo_user_id"');
    expect(joined).toContain('"organization_id"');
    expect(joined).toContain('"cloud_agent_worktree_id"');
  });
});
