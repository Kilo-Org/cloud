import { describe, expect, test } from 'vitest';
import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_agents,
  agent_environment_profile_commands,
  agent_environment_profile_instructions,
  agent_environment_profile_kilo_commands,
  agent_environment_profile_mcp_servers,
  agent_environment_profile_skills,
  agent_environment_profile_vars,
  agent_environment_profiles,
} from '@kilocode/db/schema';
import { SQL, sql } from 'drizzle-orm';
import { PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/node-postgres';
import {
  applyDefaultProfile,
  getEffectiveDefaultProfileId,
  getProfile,
  getProfileOverview,
  listProfileMetadata,
  listProfileSelectorSummaries,
  listProfiles,
  resolveEffectiveDefaultProfileId,
} from './profile-service';
import { createLimitTestDb } from './profile-limit-test-db';
import { listVarsForProfile } from './profile-vars-service';
import { listMcpServersForProfile } from './profile-mcp-service';
import { listSkillsForProfile } from './profile-skills-service';
import { listAgentsForProfile } from './profile-agents-service';
import { listKiloCommandsForProfile } from './profile-kilo-commands-service';
import { listInstructionsForProfile } from './profile-instructions-service';
import { MASKED_SECRET_VALUE, type ProfileMetadata, type ProfileOwner } from './types';

const OWNER: ProfileOwner = { type: 'user', id: 'user_test' };

type SelectQuery = {
  table: unknown;
  selection: Record<string, unknown>;
  where?: unknown;
  joins: Array<{ kind: 'left' | 'inner'; cte?: string; table?: unknown; condition?: unknown }>;
  ctes: string[];
  orderBy?: unknown[];
  groupBy?: unknown[];
  limit?: number;
};

type RecordedCte = {
  name: string;
  table: unknown;
  selection: Record<string, unknown>;
  where?: unknown;
  groupBy: unknown[];
  joins: SelectQuery['joins'];
};

type CteColumns = {
  __name: string;
};

function createSelectTestDb(rows: unknown[]) {
  const queries: SelectQuery[] = [];
  const ctes: RecordedCte[] = [];

  function cteColumns(name: string): CteColumns {
    return { __name: name };
  }

  function createQueryBuilder(selection: Record<string, unknown>, selectedCtes: CteColumns[] = []) {
    const entry: SelectQuery = {
      table: null,
      selection,
      joins: [],
      ctes: selectedCtes.map(cte => cte.__name),
    };
    const query = {
      __entry: entry,
      from(table: unknown) {
        entry.table = table;
        return query;
      },
      where(condition: unknown) {
        entry.where = condition;
        return query;
      },
      orderBy(...args: unknown[]) {
        entry.orderBy = args;
        return query;
      },
      limit(limit: number) {
        entry.limit = limit;
        return query;
      },
      leftJoin(table: CteColumns, condition?: unknown) {
        entry.joins.push({ kind: 'left', cte: table.__name, condition });
        return query;
      },
      innerJoin(table: unknown, condition?: unknown) {
        const cte = (table as { __name?: string } | undefined)?.__name;
        entry.joins.push({ kind: 'inner', cte, table, condition });
        return query;
      },
      groupBy(...args: unknown[]) {
        entry.groupBy = args;
        return query;
      },
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
        queries.push(entry);
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
      catch(onRejected?: (reason: unknown) => unknown) {
        return Promise.resolve(rows).catch(onRejected);
      },
      finally(onFinally?: () => void) {
        return Promise.resolve(rows).finally(onFinally);
      },
    };
    return query;
  }

  const db = {
    $with(name: string) {
      return {
        as(builder: { __entry?: SelectQuery }) {
          const entry = builder.__entry;
          if (!entry) throw new Error('$with().as() received a non-select builder');
          ctes.push({
            name,
            table: entry.table,
            selection: entry.selection,
            where: entry.where,
            groupBy: entry.groupBy ?? [],
            joins: entry.joins,
          });
          return cteColumns(name);
        },
      };
    },
    with(...selectedCtes: CteColumns[]) {
      return {
        select(selection: Record<string, unknown>) {
          return createQueryBuilder(selection, selectedCtes);
        },
      };
    },
    select(selection: Record<string, unknown>) {
      return createQueryBuilder(selection);
    },
  } as unknown as WorkerDb;
  return { db, queries, ctes };
}

function renderQuerySql(selection: Record<string, unknown>, table: unknown): string {
  const queryDb = drizzle({ client: {} as never });
  const query = queryDb
    .select(selection as Record<string, SQL>)
    .from(table as PgTable)
    .getSQL();
  return new PgDialect().sqlToQuery(query).sql.toLowerCase();
}

function assertOwnershipFilter(condition: unknown, profileId: string, owner: ProfileOwner) {
  expect(condition).toBeInstanceOf(SQL);
  const rendered = new PgDialect().sqlToQuery(condition as SQL);
  const sqlText = rendered.sql.toLowerCase();
  expect(sqlText).toContain('"id" =');
  expect(sqlText).toContain('owned_by_user_id');
  expect(sqlText).toContain('"owned_by_organization_id" is null');
  expect(rendered.params).toEqual(expect.arrayContaining([profileId, owner.id]));
}

const CHILD_TABLES = [
  'agent_environment_profile_vars',
  'agent_environment_profile_commands',
  'agent_environment_profile_mcp_servers',
  'agent_environment_profile_skills',
  'agent_environment_profile_agents',
  'agent_environment_profile_kilo_commands',
  'agent_environment_profile_instructions',
];

const SUMMARY_COUNT_CTES = [
  { name: 'profile_var_counts', table: agent_environment_profile_vars },
  { name: 'profile_command_counts', table: agent_environment_profile_commands },
  { name: 'profile_mcp_server_counts', table: agent_environment_profile_mcp_servers },
  { name: 'profile_skill_counts', table: agent_environment_profile_skills },
  { name: 'profile_agent_counts', table: agent_environment_profile_agents },
  { name: 'profile_kilo_command_counts', table: agent_environment_profile_kilo_commands },
  { name: 'profile_instruction_counts', table: agent_environment_profile_instructions },
];

const SELECTOR_COUNT_CTES = SUMMARY_COUNT_CTES.slice(0, 2);

describe('profile listing queries', () => {
  const metadataRow: ProfileMetadata = {
    id: 'profile-1',
    name: 'Alpha',
    description: null,
    isDefault: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  function expectGroupedCounts(
    query: SelectQuery,
    ctes: RecordedCte[],
    expected: ReadonlyArray<{ name: string; table: unknown }>,
    scopeProfileId?: string
  ) {
    expect(query.ctes).toEqual(expected.map(item => item.name));
    expect(ctes.map(cte => cte.name)).toEqual(expected.map(item => item.name));
    expect(query.joins).toHaveLength(expected.length);

    const selectionSql = renderQuerySql(query.selection, query.table);
    expect(selectionSql).not.toContain('(select count(*)');
    expect(selectionSql).not.toContain('count(*)::int');

    for (const { name, table } of expected) {
      const cte = ctes.find(candidate => candidate.name === name);
      expect(cte).toBeDefined();
      expect(cte?.table).toBe(table);
      expect(cte?.where).toBeInstanceOf(SQL);
      const cteWhere = renderCondition(cte?.where);
      expect(cteWhere.sql).toContain('owned_by_user_id');
      expect(cteWhere.params).toContain(OWNER.id);
      if (scopeProfileId !== undefined) {
        expect(cteWhere.sql).toContain('"agent_environment_profiles"."id" =');
        expect(cteWhere.params).toContain(scopeProfileId);
      }
      expect(cte?.groupBy).toHaveLength(1);
      expect(renderOrderBy(cte?.groupBy).toLowerCase()).toContain('"profile_id"');

      const cteJoin = cte?.joins.find(
        candidate => candidate.kind === 'inner' && candidate.table === agent_environment_profiles
      );
      expect(cteJoin).toBeDefined();
      const cteJoinSql = renderCondition(cteJoin?.condition).sql;
      expect(cteJoinSql).toContain('"profile_id"');
      expect(cteJoinSql).toContain('"agent_environment_profiles"."id"');

      const cteSql = renderQuerySql(cte?.selection ?? {}, cte?.table);
      expect(cteSql).toContain('count(*)::int');
      expect(cteSql).not.toContain('agent_environment_profiles');

      const join = query.joins.find(candidate => candidate.cte === name);
      expect(join).toBeDefined();
      const joinSql = renderCondition(join?.condition).sql;
      expect(joinSql).toContain(`"${name}"."profile_id"`);
      expect(joinSql).toContain('"agent_environment_profiles"."id"');

      expect(selectionSql).toContain(`coalesce("${name}"."count", 0)`);
    }
  }

  test('listProfileMetadata reads metadata in one query without child-table counts', async () => {
    const { db, queries } = createSelectTestDb([metadataRow]);

    await expect(listProfileMetadata(db, OWNER)).resolves.toEqual([metadataRow]);

    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(agent_environment_profiles);
    expect(renderQuerySql(queries[0].selection, queries[0].table)).not.toContain('count(*)');
  });

  test('listProfileSelectorSummaries reads metadata with only var and command counts', async () => {
    const summaryRow = {
      ...metadataRow,
      varCount: '2',
      commandCount: 0,
    };
    const { db, queries, ctes } = createSelectTestDb([summaryRow]);

    await expect(listProfileSelectorSummaries(db, OWNER)).resolves.toEqual([
      {
        ...metadataRow,
        varCount: 2,
        commandCount: 0,
      },
    ]);

    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(agent_environment_profiles);
    const where = new PgDialect().sqlToQuery(queries[0].where as SQL);
    expect(where.sql.toLowerCase()).toContain('owned_by_user_id');
    expect(where.params).toContain(OWNER.id);
    expectGroupedCounts(queries[0], ctes, SELECTOR_COUNT_CTES);

    const rendered = renderQuerySql(queries[0].selection, queries[0].table);
    for (const table of CHILD_TABLES.slice(2)) {
      expect(rendered).not.toContain(table);
    }
  });

  test('listProfiles folds all child-table counts into one parent SELECT', async () => {
    const summaryRow = {
      ...metadataRow,
      varCount: '2',
      commandCount: 0,
      mcpServerCount: 1,
      skillCount: 3,
      agentCount: 4,
      kiloCommandCount: 5,
      instructionCount: 6,
    };
    const { db, queries, ctes } = createSelectTestDb([summaryRow]);

    await expect(listProfiles(db, OWNER)).resolves.toEqual([
      {
        ...metadataRow,
        varCount: 2,
        commandCount: 0,
        mcpServerCount: 1,
        skillCount: 3,
        agentCount: 4,
        kiloCommandCount: 5,
        instructionCount: 6,
      },
    ]);

    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(agent_environment_profiles);
    const where = new PgDialect().sqlToQuery(queries[0].where as SQL);
    expect(where.sql.toLowerCase()).toContain('owned_by_user_id');
    expect(where.params).toContain(OWNER.id);
    expectGroupedCounts(queries[0], ctes, SUMMARY_COUNT_CTES);
  });

  test('listProfiles returns an empty list without extra queries', async () => {
    const { db, queries } = createSelectTestDb([]);

    await expect(listProfiles(db, OWNER)).resolves.toEqual([]);
    expect(queries).toHaveLength(1);
  });

  test('getProfileOverview folds counts into one ownership-filtered query', async () => {
    const summaryRow = {
      ...metadataRow,
      varCount: 2,
      commandCount: 0,
      mcpServerCount: 1,
      skillCount: 3,
      agentCount: 4,
      kiloCommandCount: 5,
      instructionCount: 6,
      lastUsedAt: '2026-04-30 01:16:12.945+00',
    };
    const { db, queries, ctes } = createSelectTestDb([summaryRow]);

    await expect(getProfileOverview(db, metadataRow.id, OWNER)).resolves.toEqual({
      ...metadataRow,
      varCount: 2,
      commandCount: 0,
      mcpServerCount: 1,
      skillCount: 3,
      agentCount: 4,
      kiloCommandCount: 5,
      instructionCount: 6,
      lastUsedAt: '2026-04-30T01:16:12.945Z',
    });

    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(agent_environment_profiles);
    assertOwnershipFilter(queries[0].where, metadataRow.id, OWNER);
    expectGroupedCounts(queries[0], ctes, SUMMARY_COUNT_CTES, metadataRow.id);

    const rendered = renderQuerySql(queries[0].selection, queries[0].table);
    expect(rendered).toContain('cli_sessions_v2');
    expect(rendered).toContain('max(coalesce("cli_sessions_v2"."last_activity_at"');
    expect(rendered).toContain(
      `where "cli_sessions_v2"."profile_id" = "agent_environment_profiles"."id"`
    );
  });

  test('getProfileOverview reports null lastUsedAt and zero counts when no rows match', async () => {
    const summaryRow = {
      ...metadataRow,
      varCount: 0,
      commandCount: 0,
      mcpServerCount: 0,
      skillCount: 0,
      agentCount: 0,
      kiloCommandCount: 0,
      instructionCount: 0,
      lastUsedAt: null,
    };
    const { db, queries, ctes } = createSelectTestDb([summaryRow]);

    await expect(getProfileOverview(db, metadataRow.id, OWNER)).resolves.toEqual({
      ...metadataRow,
      varCount: 0,
      commandCount: 0,
      mcpServerCount: 0,
      skillCount: 0,
      agentCount: 0,
      kiloCommandCount: 0,
      instructionCount: 0,
      lastUsedAt: null,
    });
    expectGroupedCounts(queries[0], ctes, SUMMARY_COUNT_CTES, metadataRow.id);
  });

  test('getProfileOverview throws NOT_FOUND when the profile is absent or unowned', async () => {
    const { db, queries } = createSelectTestDb([]);

    await expect(getProfileOverview(db, 'profile-missing', OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });

    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(agent_environment_profiles);
    assertOwnershipFilter(queries[0].where, 'profile-missing', OWNER);
  });
});

type ProfileReadQuery = {
  table: unknown;
  selection?: Record<string, unknown>;
  where?: unknown;
  orderBy?: unknown[];
  limit?: number;
};

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createProfileReadDb(options: { rows: Map<unknown, unknown[]>; holdProfile?: boolean }) {
  const queries: ProfileReadQuery[] = [];
  const profileGate = createDeferred<void>();
  const db = {
    select(selection?: Record<string, unknown>) {
      const entry: ProfileReadQuery = { table: null, selection };
      const execute = () => {
        queries.push(entry);
        const rows = filterSeededRows(entry, options.rows.get(entry.table) ?? [], options.rows).map(
          row =>
            entry.selection && isSeededRow(row)
              ? Object.fromEntries(
                  Object.keys(entry.selection)
                    .filter(key => key in row)
                    .map(key => [key, row[key]])
                )
              : row
        );
        if (options.holdProfile && entry.table === agent_environment_profiles) {
          return profileGate.promise.then(() => rows);
        }
        return Promise.resolve(rows);
      };
      const query = {
        from(table: unknown) {
          entry.table = table;
          return query;
        },
        where(condition: unknown) {
          entry.where = condition;
          return query;
        },
        orderBy(...args: unknown[]) {
          entry.orderBy = args;
          return query;
        },
        limit(limit: number) {
          entry.limit = limit;
          return query;
        },
        then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
          return execute().then(onFulfilled, onRejected);
        },
        catch(onRejected: (reason: unknown) => unknown) {
          return execute().catch(onRejected);
        },
        finally(onFinally: () => void) {
          return execute().finally(onFinally);
        },
      };
      return query;
    },
  } as unknown as WorkerDb;
  return { db, queries, releaseProfile: () => profileGate.resolve() };
}

function renderCondition(condition: unknown) {
  const rendered = new PgDialect().sqlToQuery(condition as SQL);
  return { sql: rendered.sql.toLowerCase(), params: rendered.params };
}

function isSeededRow(row: unknown): row is Record<string, unknown> {
  return typeof row === 'object' && row !== null;
}

function ownershipColumnFor(sqlText: string): 'owned_by_user_id' | 'owned_by_organization_id' {
  return sqlText.includes('"owned_by_user_id" =') ? 'owned_by_user_id' : 'owned_by_organization_id';
}

/**
 * Apply the rendered ownership predicate to seeded rows. The fake executes no
 * SQL, so it reads the condition's parameter order: profile reads filter by
 * profile id and owner id; child reads filter by profile id and require an
 * owner-matching seeded profile for the EXISTS predicate.
 */
function filterSeededRows(
  entry: ProfileReadQuery,
  rows: unknown[],
  rowsByTable: Map<unknown, unknown[]>
): unknown[] {
  if (!entry.where) return rows;
  const where = renderCondition(entry.where);
  const ownershipColumn = ownershipColumnFor(where.sql);

  if (entry.table === agent_environment_profiles) {
    const [profileId, ownerId] = where.params;
    return rows.filter(
      row => isSeededRow(row) && row.id === profileId && row[ownershipColumn] === ownerId
    );
  }

  if (where.sql.includes('exists')) {
    const [childProfileId, existsProfileId, ownerId] = where.params;
    const profileRows = rowsByTable.get(agent_environment_profiles) ?? [];
    const ownedProfileExists = profileRows.some(
      row => isSeededRow(row) && row.id === existsProfileId && row[ownershipColumn] === ownerId
    );
    if (!ownedProfileExists) return [];
    return rows.filter(row => isSeededRow(row) && row.profile_id === childProfileId);
  }

  return rows.filter(row => isSeededRow(row) && row.profile_id === where.params[0]);
}

function renderOrderBy(args: unknown[] | undefined): string {
  return (args ?? [])
    .map(arg => new PgDialect().sqlToQuery(sql`${arg as SQL}`).sql.toLowerCase())
    .join(', ');
}

function assertScopedChildRead(query: ProfileReadQuery, profileId: string, owner: ProfileOwner) {
  const where = renderCondition(query.where);
  expect(where.sql).toContain('exists');
  expect(where.sql).toContain('"agent_environment_profiles"."id" =');
  expect(where.sql).toContain('"profile_id" =');
  expect(where.sql).toContain(
    owner.type === 'user' ? 'owned_by_user_id' : 'owned_by_organization_id'
  );
  expect(where.sql).toContain(
    owner.type === 'user' ? '"owned_by_organization_id" is null' : '"owned_by_user_id" is null'
  );
  expect(where.params).toContain(profileId);
  expect(where.params).toContain(owner.id);
}

describe('getProfile', () => {
  const PROFILE_ID = 'profile-1';
  const CREATED_AT = '2026-01-01T00:00:00.000Z';
  const UPDATED_AT = '2026-01-02T00:00:00.000Z';
  const PROFILE_ROW = {
    id: PROFILE_ID,
    name: 'Alpha',
    description: 'Primary profile',
    isDefault: true,
    owned_by_user_id: OWNER.id,
    owned_by_organization_id: null,
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
    lastUsedAt: '2026-04-30 01:16:12.945+00',
  };
  const CHILD_TABLES = [
    agent_environment_profile_vars,
    agent_environment_profile_commands,
    agent_environment_profile_mcp_servers,
    agent_environment_profile_skills,
    agent_environment_profile_agents,
    agent_environment_profile_kilo_commands,
    agent_environment_profile_instructions,
  ];

  const populatedRows = new Map<unknown, unknown[]>([
    [agent_environment_profiles, [PROFILE_ROW]],
    [
      agent_environment_profile_vars,
      [
        {
          profile_id: PROFILE_ID,
          key: 'API_KEY',
          value: '***',
          isSecret: true,
          delivery: 'env',
          allowedHosts: null,
          locations: null,
          createdAt: CREATED_AT,
          updatedAt: UPDATED_AT,
        },
      ],
    ],
    [
      agent_environment_profile_commands,
      [{ profile_id: PROFILE_ID, sequence: 1, command: 'pnpm test' }],
    ],
    [
      agent_environment_profile_mcp_servers,
      [
        {
          id: 'mcp-1',
          profile_id: PROFILE_ID,
          name: 'docs',
          type: 'remote',
          enabled: true,
          timeout: 30,
          config: {
            url: 'https://mcp.example.com',
            headers: {
              Authorization: {
                encryptedData: 'ciphertext',
                encryptedDEK: 'dek',
                algorithm: 'rsa-aes-256-gcm',
                version: 1,
              },
              Region: 'eu',
            },
          },
          created_at: CREATED_AT,
          updated_at: UPDATED_AT,
        },
      ],
    ],
    [
      agent_environment_profile_skills,
      [
        {
          id: 'skill-1',
          profile_id: PROFILE_ID,
          name: 'review',
          description: 'Review skill',
          source_type: 'custom',
          source_url: null,
          raw_markdown: '# Review',
          files: { 'notes.txt': 'notes' },
          enabled: true,
          created_at: CREATED_AT,
          updated_at: UPDATED_AT,
        },
      ],
    ],
    [
      agent_environment_profile_agents,
      [
        {
          id: 'agent-1',
          profile_id: PROFILE_ID,
          slug: 'reviewer',
          name: 'Reviewer',
          config: { prompt: 'Review changes' },
          created_at: CREATED_AT,
          updated_at: UPDATED_AT,
        },
      ],
    ],
    [
      agent_environment_profile_kilo_commands,
      [
        {
          id: 'kilo-command-1',
          profile_id: PROFILE_ID,
          name: 'deploy',
          description: 'Deploy changes',
          template: 'Deploy now',
          agent: 'build',
          model: null,
          subtask: false,
          enabled: true,
          sort_order: 2,
          created_at: CREATED_AT,
          updated_at: UPDATED_AT,
        },
      ],
    ],
    [
      agent_environment_profile_instructions,
      [
        {
          id: 'instruction-1',
          profile_id: PROFILE_ID,
          name: 'rules',
          content: 'Follow the rules',
          enabled: true,
          created_at: CREATED_AT,
          updated_at: UPDATED_AT,
        },
      ],
    ],
  ]);

  test('checks owner-scoped profile and usage before reading collections', async () => {
    const { db, queries, releaseProfile } = createProfileReadDb({
      rows: populatedRows,
      holdProfile: true,
    });
    let settled = false;
    const request = getProfile(db, PROFILE_ID, OWNER).then(
      value => {
        settled = true;
        return value;
      },
      error => {
        settled = true;
        throw error;
      }
    );

    await Promise.resolve();
    expect(settled).toBe(false);
    expect(queries.map(query => query.table)).toEqual([agent_environment_profiles]);
    expect(queries).toHaveLength(1);

    const profileQuery = queries[0];
    const profileWhere = renderCondition(profileQuery.where);
    expect(profileWhere.sql).toContain('owned_by_user_id');
    expect(profileWhere.sql).toContain('"owned_by_organization_id" is null');
    expect(profileWhere.params).toEqual(expect.arrayContaining([PROFILE_ID, OWNER.id]));
    const profileSelection = renderQuerySql(
      profileQuery.selection ?? {},
      agent_environment_profiles
    );
    expect(profileSelection).toContain('cli_sessions_v2');
    expect(profileSelection).toContain('max(coalesce("cli_sessions_v2"."last_activity_at"');
    expect(profileSelection).toContain('"cli_sessions_v2"."created_at"');

    releaseProfile();
    const result = await request;
    expect(queries.map(query => query.table)).toEqual(
      expect.arrayContaining([agent_environment_profiles, ...CHILD_TABLES])
    );
    expect(queries).toHaveLength(8);

    for (const query of queries.filter(query => query.table !== agent_environment_profiles)) {
      assertScopedChildRead(query, PROFILE_ID, OWNER);
    }

    const varsQuery = queries.find(query => query.table === agent_environment_profile_vars);
    const varsSelection = renderQuerySql(
      varsQuery?.selection ?? {},
      agent_environment_profile_vars
    );
    expect(varsSelection).toContain('case');
    expect(varsSelection).toContain('is_secret');
    expect(varsSelection).toContain('delivery');
    expect(varsSelection).toContain("then '***'");

    const orderBySubstring = new Map<unknown, string[]>([
      [agent_environment_profile_vars, ['"agent_environment_profile_vars"."key"']],
      [agent_environment_profile_commands, ['"agent_environment_profile_commands"."sequence"']],
      [agent_environment_profile_mcp_servers, ['"agent_environment_profile_mcp_servers"."name"']],
      [agent_environment_profile_skills, ['"agent_environment_profile_skills"."name"']],
      [agent_environment_profile_agents, ['"agent_environment_profile_agents"."slug"']],
      [
        agent_environment_profile_kilo_commands,
        [
          '"agent_environment_profile_kilo_commands"."sort_order"',
          '"agent_environment_profile_kilo_commands"."name"',
        ],
      ],
      [agent_environment_profile_instructions, ['"agent_environment_profile_instructions"."name"']],
    ]);
    for (const query of queries.filter(query => query.table !== agent_environment_profiles)) {
      const renderedOrderBy = renderOrderBy(query.orderBy);
      for (const fragment of orderBySubstring.get(query.table) ?? []) {
        expect(renderedOrderBy).toContain(fragment);
      }
    }

    expect(result).toEqual({
      id: PROFILE_ID,
      name: 'Alpha',
      description: 'Primary profile',
      isDefault: true,
      createdAt: CREATED_AT,
      updatedAt: UPDATED_AT,
      lastUsedAt: '2026-04-30T01:16:12.945Z',
      vars: [
        {
          key: 'API_KEY',
          value: '***',
          isSecret: true,
          delivery: 'env',
          allowedHosts: null,
          locations: null,
          createdAt: CREATED_AT,
          updatedAt: UPDATED_AT,
        },
      ],
      commands: [{ sequence: 1, command: 'pnpm test' }],
      mcpServers: [
        {
          id: 'mcp-1',
          name: 'docs',
          type: 'remote',
          enabled: true,
          timeout: 30,
          config: {
            url: 'https://mcp.example.com',
            headers: {
              Authorization: MASKED_SECRET_VALUE,
              Region: MASKED_SECRET_VALUE,
            },
          },
          createdAt: CREATED_AT,
          updatedAt: UPDATED_AT,
        },
      ],
      skills: [
        {
          id: 'skill-1',
          name: 'review',
          description: 'Review skill',
          sourceType: 'custom',
          sourceUrl: null,
          rawMarkdown: '# Review',
          files: { 'notes.txt': 'notes' },
          enabled: true,
          createdAt: CREATED_AT,
          updatedAt: UPDATED_AT,
        },
      ],
      agents: [
        {
          id: 'agent-1',
          slug: 'reviewer',
          name: 'Reviewer',
          config: { prompt: 'Review changes' },
          createdAt: CREATED_AT,
          updatedAt: UPDATED_AT,
        },
      ],
      kiloCommands: [
        {
          id: 'kilo-command-1',
          name: 'deploy',
          description: 'Deploy changes',
          template: 'Deploy now',
          agent: 'build',
          model: null,
          subtask: false,
          enabled: true,
          sortOrder: 2,
          createdAt: CREATED_AT,
          updatedAt: UPDATED_AT,
        },
      ],
      instructions: [
        {
          id: 'instruction-1',
          name: 'rules',
          content: 'Follow the rules',
          enabled: true,
          createdAt: CREATED_AT,
          updatedAt: UPDATED_AT,
        },
      ],
    });
  });

  test('constrains every read to the organization owner', async () => {
    const ORG_OWNER: ProfileOwner = { type: 'organization', id: 'org-1' };
    const orgRows = new Map(populatedRows);
    orgRows.set(agent_environment_profiles, [
      {
        ...PROFILE_ROW,
        owned_by_user_id: null,
        owned_by_organization_id: ORG_OWNER.id,
      },
    ]);
    const { db, queries } = createProfileReadDb({ rows: orgRows });

    await getProfile(db, PROFILE_ID, ORG_OWNER);

    expect(queries).toHaveLength(8);
    const profileQuery = queries.find(query => query.table === agent_environment_profiles);
    const profileWhere = renderCondition(profileQuery?.where);
    expect(profileWhere.sql).toContain('owned_by_organization_id');
    expect(profileWhere.sql).toContain('"owned_by_user_id" is null');
    expect(profileWhere.params).toEqual(expect.arrayContaining([PROFILE_ID, ORG_OWNER.id]));
    for (const query of queries.filter(query => query.table !== agent_environment_profiles)) {
      assertScopedChildRead(query, PROFILE_ID, ORG_OWNER);
      expect(renderCondition(query.where).sql).toContain('"owned_by_user_id" is null');
    }
  });

  test('returns empty collections and null usage for an owned profile', async () => {
    const rows = new Map<unknown, unknown[]>([
      [agent_environment_profiles, [{ ...PROFILE_ROW, lastUsedAt: null }]],
      ...CHILD_TABLES.map(table => [table, []] as [unknown, unknown[]]),
    ]);
    const { db, queries } = createProfileReadDb({ rows });

    await expect(getProfile(db, PROFILE_ID, OWNER)).resolves.toMatchObject({
      id: PROFILE_ID,
      lastUsedAt: null,
      vars: [],
      commands: [],
      mcpServers: [],
      skills: [],
      agents: [],
      kiloCommands: [],
      instructions: [],
    });
    expect(queries).toHaveLength(8);
  });

  test('returns NOT_FOUND without reading collections for absent and cross-owner profile IDs', async () => {
    for (const owner of [OWNER, { type: 'organization', id: 'org-other' } as ProfileOwner]) {
      const foreignProfileRow = {
        ...PROFILE_ROW,
        id: 'profile-owned-by-someone-else',
        owned_by_user_id: owner.type === 'user' ? 'user-someone-else' : null,
        owned_by_organization_id: owner.type === 'organization' ? 'org-someone-else' : null,
      };
      const cases = [
        { profileId: 'profile-missing', rows: new Map<unknown, unknown[]>() },
        {
          profileId: 'profile-owned-by-someone-else',
          rows: new Map<unknown, unknown[]>([[agent_environment_profiles, [foreignProfileRow]]]),
        },
      ];

      for (const { profileId, rows } of cases) {
        const { db, queries } = createProfileReadDb({ rows });

        await expect(getProfile(db, profileId, owner)).rejects.toMatchObject({
          code: 'NOT_FOUND',
          message: 'Profile not found',
        });

        expect(queries).toHaveLength(1);
        expect(queries[0].table).toBe(agent_environment_profiles);
        const where = renderCondition(queries[0].where);
        expect(where.sql).toContain(
          owner.type === 'user' ? 'owned_by_user_id' : 'owned_by_organization_id'
        );
        expect(where.sql).toContain(
          owner.type === 'user'
            ? '"owned_by_organization_id" is null'
            : '"owned_by_user_id" is null'
        );
        expect(where.params).toEqual(expect.arrayContaining([profileId, owner.id]));
      }
    }
  });
});

describe('collection readers without an owner', () => {
  test('keep profile-only filtering for callers that authorize separately', async () => {
    const { db, queries } = createProfileReadDb({ rows: new Map() });

    await Promise.all([
      listVarsForProfile(db, 'profile-1'),
      listMcpServersForProfile(db, 'profile-1'),
      listSkillsForProfile(db, 'profile-1'),
      listAgentsForProfile(db, 'profile-1'),
      listKiloCommandsForProfile(db, 'profile-1'),
      listInstructionsForProfile(db, 'profile-1'),
    ]);

    expect(queries).toHaveLength(6);
    for (const query of queries) {
      const where = renderCondition(query.where);
      expect(where.sql).toContain('"profile_id" =');
      expect(where.sql).not.toContain('exists');
      expect(where.sql).not.toContain('owned_by');
      expect(where.params).toEqual(['profile-1']);
    }
  });
});

/**
 * The flip takes the caller's open transaction, so every case runs it the way a
 * production caller does: the clear and the set-true share one unit.
 */
async function applyDefaultInTransaction(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner
): Promise<void> {
  await db.transaction(async tx => {
    await applyDefaultProfile(tx, profileId, owner);
  });
}

describe('resolveEffectiveDefaultProfileId', () => {
  test('prefers the personal default when personal defaults are included by default', () => {
    expect(
      resolveEffectiveDefaultProfileId({
        personalDefaultProfileId: 'profile-personal',
        organizationDefaultProfileId: 'profile-org',
      })
    ).toBe('profile-personal');
  });

  test('falls back to the organization default without a personal default', () => {
    expect(
      resolveEffectiveDefaultProfileId({
        personalDefaultProfileId: null,
        organizationDefaultProfileId: 'profile-org',
      })
    ).toBe('profile-org');
  });

  test('ignores the personal default for an organization-scoped credential', () => {
    expect(
      resolveEffectiveDefaultProfileId({
        personalDefaultProfileId: 'profile-personal',
        organizationDefaultProfileId: 'profile-org',
        includePersonalDefault: false,
      })
    ).toBe('profile-org');
  });

  test('returns null when no allowed default exists', () => {
    expect(
      resolveEffectiveDefaultProfileId({
        personalDefaultProfileId: null,
        organizationDefaultProfileId: null,
      })
    ).toBeNull();
    expect(
      resolveEffectiveDefaultProfileId({
        personalDefaultProfileId: 'profile-personal',
        includePersonalDefault: false,
      })
    ).toBeNull();
  });
});

describe('getEffectiveDefaultProfileId', () => {
  function createDefaultLookupTestDb(rows: Array<{ id: string }>) {
    const queries: Array<{ where?: unknown; orderBy?: unknown }> = [];
    const db = {
      select() {
        const query = {
          from() {
            const entry: { where?: unknown; orderBy?: unknown } = {};
            queries.push(entry);
            return query;
          },
          where(condition: unknown) {
            Object.assign(queries[queries.length - 1], { where: condition });
            return query;
          },
          orderBy(condition: unknown) {
            Object.assign(queries[queries.length - 1], { orderBy: condition });
            return query;
          },
          limit: async () => rows,
        };
        return query;
      },
    } as unknown as WorkerDb;
    return { db, queries };
  }

  test('finds the personal and organization defaults in one precedence-ordered query', async () => {
    const { db, queries } = createDefaultLookupTestDb([{ id: 'profile-personal' }]);

    await expect(getEffectiveDefaultProfileId(db, 'user_test', 'org_test')).resolves.toBe(
      'profile-personal'
    );

    expect(queries).toHaveLength(1);
    const where = new PgDialect().sqlToQuery(queries[0].where as SQL);
    expect(where.sql.toLowerCase()).toContain('owned_by_user_id');
    expect(where.sql.toLowerCase()).toContain('owned_by_organization_id');
    expect(where.sql.toLowerCase()).toContain('is_default');
    expect(where.sql.toLowerCase()).toContain(' or ');
    expect(where.params).toEqual(expect.arrayContaining(['user_test', 'org_test']));

    const orderBy = new PgDialect().sqlToQuery(queries[0].orderBy as SQL);
    expect(orderBy.sql.toLowerCase()).toContain('case when');
    expect(orderBy.sql.toLowerCase()).toContain('owned_by_user_id');
    expect(orderBy.sql.toLowerCase()).toContain('then 0');
  });

  test('falls back to the organization default in the same single query', async () => {
    const { db, queries } = createDefaultLookupTestDb([{ id: 'profile-org' }]);

    await expect(getEffectiveDefaultProfileId(db, 'user_test', 'org_test')).resolves.toBe(
      'profile-org'
    );
    expect(queries).toHaveLength(1);
  });

  test('excludes the personal default for an organization-scoped lookup', async () => {
    const { db, queries } = createDefaultLookupTestDb([{ id: 'profile-org' }]);

    await expect(
      getEffectiveDefaultProfileId(db, 'user_test', 'org_test', {
        includePersonalDefault: false,
      })
    ).resolves.toBe('profile-org');

    expect(queries).toHaveLength(1);
    const where = new PgDialect().sqlToQuery(queries[0].where as SQL);
    expect(where.sql.toLowerCase()).toContain('owned_by_organization_id');
    expect(where.sql.toLowerCase()).toContain('"owned_by_user_id" is null');
    expect(where.sql.toLowerCase()).not.toContain(' or ');
    expect(where.params).toEqual(expect.arrayContaining(['org_test']));
    expect(where.params).not.toContain('user_test');
  });
});

describe('applyDefaultProfile', () => {
  test('moves the default to the profile the owner holds', async () => {
    const { db, state } = createLimitTestDb(
      2,
      [],
      [
        { id: 'profile-current', ownerType: 'user', ownerId: 'user_test', isDefault: true },
        { id: 'profile-next', ownerType: 'user', ownerId: 'user_test', isDefault: false },
      ]
    );

    await applyDefaultInTransaction(db, 'profile-next', OWNER);

    const defaultIds = state.profileRows.filter(row => row.isDefault).map(row => row.id);
    expect(defaultIds).toEqual(['profile-next']);

    // Both statements name the owner as well as the profile, so the pair moves
    // the flag only between rows this owner holds.
    const setTrue = state.defaultWrites.filter(write => write.isDefault);
    expect(setTrue).toHaveLength(1);
    expect(setTrue[0].conditionColumns).toEqual(expect.arrayContaining(['id', 'owned_by_user_id']));
    expect(setTrue[0].matchedProfileIds).toEqual(['profile-next']);

    const clear = state.defaultWrites.filter(write => !write.isDefault);
    expect(clear).toHaveLength(1);
    expect(clear[0].conditionColumns).toEqual(
      expect.arrayContaining(['owned_by_user_id', 'is_default'])
    );
    expect(clear[0].matchedProfileIds).toEqual(['profile-current']);
  });

  test('never flips a profile the owner does not hold', async () => {
    const { db, state } = createLimitTestDb(
      2,
      [],
      [
        { id: 'profile-current', ownerType: 'user', ownerId: 'user_test', isDefault: true },
        { id: 'profile-foreign', ownerType: 'user', ownerId: 'other_user', isDefault: false },
      ]
    );

    // An id-only set-true claimed the foreign row: the other owner silently
    // gained this owner's default flag, which the one-default-per-owner index
    // then reports as a unique violation on the next write. The set-true
    // update asserts one affected row, so this call fails loudly instead.
    await expect(applyDefaultInTransaction(db, 'profile-foreign', OWNER)).rejects.toThrow(
      /no profile/i
    );

    const setTrue = state.defaultWrites.filter(write => write.isDefault);
    expect(setTrue).toHaveLength(1);
    expect(setTrue[0].matchedProfileIds).toEqual([]);
    expect(state.profileRows.some(row => row.isDefault)).toBe(false);
  });

  test('resolves when the set-true update reaches exactly one profile', async () => {
    const { db, state } = createLimitTestDb(
      1,
      [],
      [{ id: 'profile-solo', ownerType: 'user', ownerId: 'user_test', isDefault: false }]
    );

    await expect(applyDefaultInTransaction(db, 'profile-solo', OWNER)).resolves.toBeUndefined();

    const setTrue = state.defaultWrites.filter(write => write.isDefault);
    expect(setTrue).toHaveLength(1);
    expect(setTrue[0].matchedProfileIds).toEqual(['profile-solo']);
    expect(state.profileRows.find(row => row.id === 'profile-solo')?.isDefault).toBe(true);
  });

  test('scopes an organization owner to the organization column', async () => {
    const organization: ProfileOwner = { type: 'organization', id: 'org_test' };
    const { db, state } = createLimitTestDb(
      1,
      [],
      [
        { id: 'org-profile', ownerType: 'organization', ownerId: 'org_test', isDefault: false },
        { id: 'user-profile', ownerType: 'user', ownerId: 'user_test', isDefault: false },
      ]
    );

    await applyDefaultInTransaction(db, 'org-profile', organization);

    const setTrue = state.defaultWrites.filter(write => write.isDefault);
    expect(setTrue).toHaveLength(1);
    const organizationColumns = ['id', 'owned_by_organization_id'];
    expect(setTrue[0].conditionColumns).toEqual(expect.arrayContaining(organizationColumns));
    expect(setTrue[0].matchedProfileIds).toEqual(['org-profile']);

    // The user-owned row carries no organization id, so the owner predicate
    // excludes it even though the update names no user column.
    expect(state.profileRows.find(row => row.id === 'user-profile')?.isDefault).toBe(false);
  });
});
