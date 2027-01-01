import { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { encodeCloudAgentRootSessionsCursor } from '@kilocode/session-ingest-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const pgResults = vi.hoisted(() => ({ rows: [] as unknown[][], error: null as Error | null }));
const pgConditions = vi.hoisted(() => ({
  values: [] as unknown[],
  joins: [] as unknown[],
  orderBys: [] as unknown[][],
  limits: [] as unknown[],
}));
const warn = vi.hoisted(() => vi.fn());
const summaries = vi.hoisted(() => ({
  value: [] as unknown[],
  fail: false,
  requests: [] as Array<Record<string, unknown>>,
  deniedOrganizations: [] as string[],
  pages: [] as Array<{ summaries: unknown[]; nextCursor: string | null }>,
}));

vi.mock('./db/pg.js', () => ({
  getPgDb: () => ({
    select: () => {
      if (pgResults.error !== null) throw pgResults.error;
      const rows = pgResults.rows.shift() ?? [];
      const chain: Record<string, unknown> = {
        from: () => chain,
        leftJoin: (_table?: unknown, condition?: unknown) => {
          if (condition !== undefined) pgConditions.joins.push(condition);
          return chain;
        },
        innerJoin: (_table: unknown, condition: unknown) => {
          pgConditions.joins.push(condition);
          return chain;
        },
        where: (condition?: unknown) => {
          pgConditions.values.push(condition);
          return chain;
        },
        orderBy: (...fields: unknown[]) => {
          pgConditions.orderBys.push(fields);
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
      if (summaries.fail) return { ok: false, code: 'transport_error' };
      const nextPage =
        summaries.pages.length > 0
          ? summaries.pages.shift()
          : { summaries: summaries.value, nextCursor: null };
      return nextPage === undefined
        ? { ok: false, code: 'transport_error' }
        : { ok: true, value: nextPage };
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
  pgConditions.orderBys = [];
  pgConditions.limits = [];
  warn.mockReset();
  summaries.value = [summary()];
  summaries.fail = false;
  summaries.requests = [];
  summaries.deniedOrganizations = [];
  summaries.pages = [];
});

describe('listHostedRootSessions discovery', () => {
  it('reads the personal index only when no organization is bound', async () => {
    pgResults.rows = [[], [], []];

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

  it('reads every summary page so an old activity row with a newer updatedAt is not missed', async () => {
    pgResults.rows = [[], [], []];
    const firstPage = Array.from({ length: 200 }, (_, index) => ({
      ...summary(),
      sessionID: `ses_${String(index).padStart(26, '0')}`,
      cloudAgentSessionId: `workspace_${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`,
      updatedAt: 100,
    }));
    const updatedOldSession = 'ses_zzzzzzzzzzzzzzzzzzzzzzzzzz';
    summaries.pages = [
      { summaries: firstPage, nextCursor: 'summary-cursor-1' },
      {
        summaries: [
          {
            ...summary(),
            sessionID: updatedOldSession,
            cloudAgentSessionId: 'workspace_ffffffff-ffff-4fff-8fff-ffffffffffff',
            updatedAt: 9_000,
          },
        ],
        nextCursor: null,
      },
    ];

    const page = await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 1,
    });

    expect(page?.items.map(item => item.kiloSessionId)).toEqual([updatedOldSession]);
    expect(page?.items[0]?.updated).toBe(9_000);
    expect(summaries.requests).toEqual([
      {
        version: 1,
        tenant: { type: 'user', id: USER_ID },
        cloudAgentOnly: true,
        limit: 200,
      },
      {
        version: 1,
        tenant: { type: 'user', id: USER_ID },
        cloudAgentOnly: true,
        limit: 200,
        cursor: 'summary-cursor-1',
      },
    ]);
  });

  it('reads only the bound organization index, never the personal one', async () => {
    const ORG_ID = '11111111-1111-4111-8111-111111111111';
    pgResults.rows = [[], [], []];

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
    pgResults.rows = [[], [], []];

    await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: ORG_ID,
      limit: 100,
    });

    expect(pgConditions.values).toHaveLength(3);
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

  it('does not forward start as Session Sync activeOrRecentSince', async () => {
    pgResults.rows = [[], [], []];

    await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 100,
      start: 5_000,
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
    const [placementJoin] = pgConditions.joins;
    if (!(placementJoin instanceof SQL)) throw new Error('Expected a manifest join');
    expect(new PgDialect().sqlToQuery(placementJoin).params).toEqual([CLOUD_ID]);
  });

  it('filters malformed session ids and probes the manifest with JSONB containment', async () => {
    const invalidNul = 'workspace_bad\u0000id';
    summaries.value = [
      summary(),
      {
        ...summary(),
        sessionID: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
        cloudAgentSessionId: invalidNul,
      },
      { ...summary(), sessionID: 'ses_cccccccccccccccccccccccccc', cloudAgentSessionId: '' },
    ];
    pgResults.rows = [[], [], []];

    await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 100,
    });

    const placementCondition = pgConditions.values.find(
      condition =>
        condition instanceof SQL &&
        new PgDialect().sqlToQuery(condition).sql.includes('session_manifest')
    );
    if (!(placementCondition instanceof SQL)) throw new Error('Expected a placement predicate');
    const query = new PgDialect().sqlToQuery(placementCondition);
    expect(query.sql).toContain('@>');
    expect(query.sql).toContain('::jsonb');
    expect(query.params).toContain(JSON.stringify([{ cloudAgentSessionId: CLOUD_ID }]));
    expect(JSON.stringify(query.params)).not.toContain('\u0000');
    expect(query.params).not.toContain('');
  });

  it('pushes workspace, start, cursor, ordering and page limit into the legacy root query', async () => {
    const cursor = encodeCloudAgentRootSessionsCursor({
      updatedAt: '2026-10-18T22:31:14.123Z',
      sessionId: SESSION_ID,
    });
    const workspaceId = 'worktree_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    pgResults.rows = [[], [], []];

    await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 10,
      workspaceId,
      start: 1_000,
      cursor,
    });

    const legacyCondition = pgConditions.values.find(
      condition =>
        condition instanceof SQL &&
        new PgDialect().sqlToQuery(condition).sql.includes(`date_bin('1 millisecond'`)
    );
    if (!(legacyCondition instanceof SQL)) throw new Error('Expected a legacy root predicate');
    const query = new PgDialect().sqlToQuery(legacyCondition);
    expect(query.sql).toContain('"cloud_agent_session_id" is not null');
    expect(query.sql).toContain('"parent_session_id" is null');
    expect(query.sql).toContain('"cloud_agent_worktree_id" =');
    expect(query.sql).toContain('"updated_at" >=');
    expect(query.sql).toContain(
      `date_bin('1 millisecond', "cli_sessions_v2"."updated_at", '1970-01-01 00:00:00+00'::timestamptz) <`
    );
    expect(query.sql).toContain(
      `date_bin('1 millisecond', "cli_sessions_v2"."updated_at", '1970-01-01 00:00:00+00'::timestamptz) =`
    );
    expect(query.sql).toContain('"session_id" <');
    expect(query.params).toContain(workspaceId);
    expect(query.params).toContain(SESSION_ID);
    expect(query.params.some(value => value instanceof Date)).toBe(true);
    expect(pgConditions.limits).toEqual([11]);
    expect(pgConditions.orderBys).toHaveLength(1);
    const orderBys = pgConditions.orderBys[0]?.map(field =>
      field instanceof SQL ? new PgDialect().sqlToQuery(field).sql : String(field)
    );
    expect(orderBys?.[0]).toContain(
      `date_bin('1 millisecond', "cli_sessions_v2"."updated_at", '1970-01-01 00:00:00+00'::timestamptz) desc`
    );
    expect(orderBys?.[1]).toContain('"session_id" desc');

    const legacyIndex = getTableConfig(cli_sessions_v2).indexes.find(
      index => index.config.name === 'IDX_cli_sessions_v2_user_updated_ms_session'
    );
    expect(legacyIndex?.config.concurrently).toBe(true);
    const dialect = new PgDialect();
    expect(
      legacyIndex?.config.columns.map(column => {
        const name = (column as { name?: unknown }).name;
        return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
      })
    ).toEqual([
      'kilo_user_id',
      `date_bin('1 millisecond', "cli_sessions_v2"."updated_at", '1970-01-01 00:00:00+00'::timestamptz)`,
      'session_id',
    ]);
  });

  it('reads legacy enrichment for listed summaries separately from the legacy-only page', async () => {
    const cursor = encodeCloudAgentRootSessionsCursor({
      updatedAt: '2026-10-18T22:31:14.123Z',
      sessionId: SESSION_ID,
    });
    const workspaceId = 'worktree_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    summaries.value = [{ ...summary(), updatedAt: 5_000 }];
    pgResults.rows = [
      [
        {
          cloudAgentSessionId: CLOUD_ID,
          worktreeId: workspaceId,
          gitUrl: null,
          gitBranch: null,
        },
      ],
      [
        {
          sessionId: SESSION_ID,
          cloudAgentSessionId: CLOUD_ID,
          worktreeId: null,
          organizationId: null,
          title: 'Retired title',
          profileId: 'profile-enriched',
          gitUrl: 'https://github.com/o/r',
          gitBranch: 'feature/enriched',
          createdOnPlatform: 'cli',
          createdAt: new Date(1).toISOString(),
          updatedAt: new Date(2).toISOString(),
        },
      ],
      [],
    ];

    const page = await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 10,
      workspaceId,
      start: 1_000,
      cursor,
    });

    expect(page?.items[0]).toMatchObject({
      profileId: 'profile-enriched',
      gitBranch: 'feature/enriched',
    });
    const queries = pgConditions.values
      .filter((condition): condition is SQL => condition instanceof SQL)
      .map(condition => new PgDialect().sqlToQuery(condition));
    const enrichment = queries.find(
      query => query.sql.includes('"session_id"') && !query.sql.includes('date_bin')
    );
    if (enrichment === undefined) throw new Error('Expected an enrichment query');
    expect(enrichment.sql).not.toContain('"updated_at" >=');
    expect(enrichment.sql).not.toContain('"cloud_agent_worktree_id" =');
    expect(enrichment.params).toContain(SESSION_ID);

    const legacyOnly = queries.find(query => query.sql.includes(`date_bin('1 millisecond'`));
    if (legacyOnly === undefined) throw new Error('Expected a legacy-only page query');
    expect(legacyOnly.sql).toMatch(/not in|<>/);
    expect(legacyOnly.sql).toContain('"cloud_agent_worktree_id" =');
    expect(legacyOnly.sql).toContain('"updated_at" >=');
    expect(legacyOnly.params).toContain(SESSION_ID);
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
      [],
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

  it('lists a pre-manifest legacy root that Session Sync has not adopted', async () => {
    const legacySession = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    const legacyCloud = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    pgResults.rows = [
      [],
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
