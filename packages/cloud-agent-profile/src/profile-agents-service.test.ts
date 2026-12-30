import { describe, expect, test } from 'vitest';
import type { WorkerDb } from '@kilocode/db';
import { agent_environment_profile_agents, agent_environment_profiles } from '@kilocode/db/schema';
import {
  MAX_AGENT_OPTIONS_KEY_LENGTH,
  MAX_PERMISSION_PATTERN_ENTRIES,
} from '@kilocode/db/schema-types';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createLimitTestDb, TEST_PROFILE_ID } from './profile-limit-test-db';
import {
  MAX_PROFILE_AGENTS,
  createAgent,
  getAgentsForSession,
  getEffectiveDefaultProfileAgents,
  getProfileAgents,
  listAgentsForProfile,
  type AgentCreateInput,
} from './profile-agents-service';
import type { ProfileOwner } from './types';

const OWNER: ProfileOwner = { type: 'user', id: 'user_test' };
const ORG_OWNER: ProfileOwner = { type: 'organization', id: 'org_test' };

function agentInput(slug: string): AgentCreateInput {
  return { slug, name: slug, config: {} };
}

describe('createAgent cap enforcement', () => {
  test('stores an agent while the profile is below the cap', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_AGENTS - 1);

    await expect(createAgent(db, TEST_PROFILE_ID, agentInput('reviewer'), OWNER)).resolves.toEqual({
      id: expect.any(String),
    });
    expect(state.rowCount).toBe(MAX_PROFILE_AGENTS);
    expect(state.lockCalls).toBe(1);
  });

  test('rejects a create at the cap without inserting', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_AGENTS);

    await expect(
      createAgent(db, TEST_PROFILE_ID, agentInput('reviewer'), OWNER)
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(state.rowCount).toBe(MAX_PROFILE_AGENTS);
    expect(state.lockCalls).toBe(1);
  });

  test('keeps concurrent creates within the per-profile cap', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_AGENTS - 1);

    const results = await Promise.allSettled([
      createAgent(db, TEST_PROFILE_ID, agentInput('first'), OWNER),
      createAgent(db, TEST_PROFILE_ID, agentInput('second'), OWNER),
    ]);

    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(state.rowCount).toBe(MAX_PROFILE_AGENTS);
    expect(state.lockCalls).toBe(2);
  });
});

describe('getAgentsForSession', () => {
  // The limit fake models inserts and locks, not this read, so a fixed row list is enough here.
  const storedRow = (slug: string, name: string, config: Record<string, unknown> = {}) => ({
    id: `agent_${slug}`,
    profile_id: TEST_PROFILE_ID,
    slug,
    name,
    config,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  });
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () =>
            Promise.resolve([
              storedRow('reviewer', 'Reviewer'),
              storedRow('explore', 'Explore', { prompt: 'x' }),
              storedRow('general', 'General'),
            ]),
        }),
      }),
    }),
  } as unknown as WorkerDb;

  test('omits stored agents whose id belongs to the CLI and names them', async () => {
    await expect(getAgentsForSession(db, TEST_PROFILE_ID)).resolves.toEqual({
      agents: [{ slug: 'reviewer', name: 'Reviewer', config: {} }],
      skippedSlugs: ['explore', 'general'],
    });
  });

  test('keeps CLI-owned ids visible to the profile editor', async () => {
    const agents = await listAgentsForProfile(db, TEST_PROFILE_ID);

    expect(agents.map(agent => ({ slug: agent.slug, config: agent.config }))).toEqual([
      { slug: 'reviewer', config: {} },
      { slug: 'explore', config: { prompt: 'x' } },
      { slug: 'general', config: {} },
    ]);
  });

  test('reads stored agents whose config predates the current map bounds', async () => {
    const storedConfig = {
      options: {
        entries: Array.from({ length: 3_000 }, () => null),
        [`key_${'k'.repeat(MAX_AGENT_OPTIONS_KEY_LENGTH)}`]: 'value',
      },
      permission: {
        bash: Object.fromEntries(
          Array.from({ length: MAX_PERMISSION_PATTERN_ENTRIES + 1 }, (_, index) => [
            `cmd/${index}`,
            'allow',
          ])
        ),
      },
    };
    const legacyDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => Promise.resolve([storedRow('legacy', 'Legacy', storedConfig)]),
          }),
        }),
      }),
    } as unknown as WorkerDb;

    await expect(getAgentsForSession(legacyDb, TEST_PROFILE_ID)).resolves.toEqual({
      agents: [{ slug: 'legacy', name: 'Legacy', config: storedConfig }],
      skippedSlugs: [],
    });
    const agents = await listAgentsForProfile(legacyDb, TEST_PROFILE_ID);
    expect(agents.map(agent => agent.config)).toEqual([storedConfig]);
  });
});

describe('getProfileAgents', () => {
  const DIALECT = new PgDialect();

  type GetAgentsQuery = {
    table: unknown;
    selection?: Record<string, unknown>;
    joinTable?: unknown;
    joinCondition?: unknown;
    where?: unknown;
    orderBy?: unknown;
  };

  function createGetAgentsDb(rows: unknown[]) {
    const queries: GetAgentsQuery[] = [];
    const db = {
      select(selection?: Record<string, unknown>) {
        const entry: GetAgentsQuery = { table: null, selection };
        const query = {
          from(table: unknown) {
            entry.table = table;
            queries.push(entry);
            return query;
          },
          leftJoin(table: unknown, condition: unknown) {
            entry.joinTable = table;
            entry.joinCondition = condition;
            return query;
          },
          where(condition: unknown) {
            entry.where = condition;
            return query;
          },
          orderBy(column: unknown) {
            entry.orderBy = column;
            return Promise.resolve(rows);
          },
        };
        return query;
      },
    } as unknown as WorkerDb;
    return { db, queries };
  }

  function selectedRow(
    slug: string,
    overrides: Partial<{
      id: string;
      slug: string;
      name: string;
      config: Record<string, unknown>;
      created_at: string;
      updated_at: string;
    }> = {}
  ) {
    return {
      agent_environment_profiles: {
        id: TEST_PROFILE_ID,
        owned_by_user_id: OWNER.id,
        owned_by_organization_id: null,
      },
      agent_environment_profile_agents: {
        id: `agent_${slug}`,
        profile_id: TEST_PROFILE_ID,
        slug,
        name: slug,
        config: {},
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        ...overrides,
      },
    };
  }

  function renderSql(condition: unknown) {
    return DIALECT.sqlToQuery(condition as SQL);
  }

  test('resolves ownership and agents in one LEFT JOIN query', async () => {
    const { db, queries } = createGetAgentsDb([
      selectedRow('reviewer'),
      selectedRow('explore', { config: { prompt: 'x' } }),
    ]);

    const agents = await getProfileAgents(db, TEST_PROFILE_ID, OWNER);

    expect(agents).toEqual([
      {
        id: 'agent_reviewer',
        slug: 'reviewer',
        name: 'reviewer',
        config: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'agent_explore',
        slug: 'explore',
        name: 'explore',
        config: { prompt: 'x' },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(agent_environment_profiles);
    expect(queries[0].joinTable).toBe(agent_environment_profile_agents);
    const joinSql = renderSql(queries[0].joinCondition).sql.toLowerCase();
    expect(joinSql).toContain('"agent_environment_profile_agents"."profile_id"');
    expect(joinSql).toContain('"agent_environment_profiles"."id"');
    const where = renderSql(queries[0].where);
    expect(where.sql.toLowerCase()).toContain('"id" =');
    expect(where.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(where.params).toEqual(expect.arrayContaining([TEST_PROFILE_ID, OWNER.id]));
  });

  test('returns an empty list for an accessible profile with no agents', async () => {
    const { db, queries } = createGetAgentsDb([
      {
        agent_environment_profiles: {
          id: TEST_PROFILE_ID,
          owned_by_user_id: OWNER.id,
          owned_by_organization_id: null,
        },
        agent_environment_profile_agents: null,
      },
    ]);

    await expect(getProfileAgents(db, TEST_PROFILE_ID, OWNER)).resolves.toEqual([]);
    expect(queries).toHaveLength(1);
  });

  test('throws NOT_FOUND when the profile is absent or unowned', async () => {
    const { db, queries } = createGetAgentsDb([]);

    await expect(getProfileAgents(db, TEST_PROFILE_ID, OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
    expect(queries).toHaveLength(1);
  });

  test('allows the personal fallback only for an organization owner', async () => {
    const { db: orgDb, queries: orgQueries } = createGetAgentsDb([selectedRow('reviewer')]);

    await getProfileAgents(orgDb, TEST_PROFILE_ID, ORG_OWNER, { personalUserId: 'user_personal' });

    const orgWhere = renderSql(orgQueries[0].where);
    expect(orgWhere.sql.toLowerCase()).toContain('"owned_by_organization_id" =');
    expect(orgWhere.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(orgWhere.params).toEqual(
      expect.arrayContaining([TEST_PROFILE_ID, ORG_OWNER.id, 'user_personal'])
    );

    const { db: personalDb, queries: personalQueries } = createGetAgentsDb([
      selectedRow('reviewer'),
    ]);

    await getProfileAgents(personalDb, TEST_PROFILE_ID, OWNER, { personalUserId: 'user_other' });

    const personalWhere = renderSql(personalQueries[0].where);
    expect(personalWhere.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(personalWhere.sql.toLowerCase()).not.toContain('"owned_by_organization_id"');
    expect(personalWhere.params).toEqual(expect.arrayContaining([TEST_PROFILE_ID, OWNER.id]));
    expect(personalWhere.params).not.toContain('user_other');
  });
});

describe('getEffectiveDefaultProfileAgents', () => {
  const DIALECT = new PgDialect();

  type QueryEntry = {
    isSubquery: boolean;
    selection?: Record<string, unknown>;
    table?: unknown;
    joinTable?: unknown;
    joinCondition?: unknown;
    where?: unknown;
    orderBy?: unknown;
    limit?: unknown;
  };

  function createDefaultAgentsDb(rows: unknown[]) {
    const executed: QueryEntry[] = [];
    const subqueries: QueryEntry[] = [];
    const db = {
      select(selection?: Record<string, unknown>) {
        const isSubquery = selection !== undefined;
        const entry: QueryEntry = { isSubquery, selection };
        if (isSubquery) subqueries.push(entry);
        const query = {
          from(table: unknown) {
            entry.table = table;
            if (!isSubquery) executed.push(entry);
            return query;
          },
          leftJoin(table: unknown, condition: unknown) {
            entry.joinTable = table;
            entry.joinCondition = condition;
            return query;
          },
          where(condition: unknown) {
            entry.where = condition;
            return query;
          },
          orderBy(column: unknown) {
            entry.orderBy = column;
            return query;
          },
          limit(limit: unknown) {
            entry.limit = limit;
            return sql`(select ${agent_environment_profiles.id} from ${agent_environment_profiles} where ${entry.where as SQL} order by ${entry.orderBy as SQL} limit ${limit as number})`;
          },
          then(
            onFulfilled?: (value: unknown[]) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) {
            return Promise.resolve(rows).then(onFulfilled, onRejected);
          },
        };
        return query;
      },
    } as unknown as WorkerDb;
    return { db, executed, subqueries };
  }

  function selectedRow(slug: string) {
    return {
      agent_environment_profiles: {
        id: TEST_PROFILE_ID,
        owned_by_user_id: OWNER.id,
        owned_by_organization_id: null,
      },
      agent_environment_profile_agents: {
        id: `agent_${slug}`,
        profile_id: TEST_PROFILE_ID,
        slug,
        name: slug,
        config: {},
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    };
  }

  function emptyAgentRow() {
    return {
      agent_environment_profiles: {
        id: TEST_PROFILE_ID,
        owned_by_user_id: OWNER.id,
        owned_by_organization_id: null,
      },
      agent_environment_profile_agents: null,
    };
  }

  function renderSql(condition: unknown) {
    return DIALECT.sqlToQuery(condition as SQL);
  }

  test('loads the personal default profile agents in one executed query', async () => {
    const { db, executed, subqueries } = createDefaultAgentsDb([selectedRow('reviewer')]);

    const agents = await getEffectiveDefaultProfileAgents(db, OWNER);

    expect(agents).toEqual([
      {
        id: 'agent_reviewer',
        slug: 'reviewer',
        name: 'reviewer',
        config: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    expect(executed).toHaveLength(1);
    expect(subqueries).toHaveLength(1);
    expect(executed[0].table).toBe(agent_environment_profiles);
    expect(executed[0].joinTable).toBe(agent_environment_profile_agents);
    const subWhere = renderSql(subqueries[0].where);
    expect(subWhere.sql.toLowerCase()).toContain('"is_default" =');
    expect(subWhere.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(subWhere.sql.toLowerCase()).not.toContain('"owned_by_organization_id"');
    expect(subWhere.params).toEqual(expect.arrayContaining([OWNER.id]));
  });

  test('allows the personal default to take precedence in org context in one query', async () => {
    const { db, executed, subqueries } = createDefaultAgentsDb([selectedRow('reviewer')]);

    await getEffectiveDefaultProfileAgents(db, ORG_OWNER, { personalUserId: 'user_personal' });

    expect(executed).toHaveLength(1);
    expect(subqueries).toHaveLength(1);
    const subWhere = renderSql(subqueries[0].where);
    expect(subWhere.sql.toLowerCase()).toContain('"owned_by_organization_id" =');
    expect(subWhere.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(subWhere.params).toEqual(expect.arrayContaining([ORG_OWNER.id, 'user_personal']));
    const orderBy = renderSql(subqueries[0].orderBy);
    expect(orderBy.sql.toLowerCase()).toContain('case when');
    expect(orderBy.params).toEqual(expect.arrayContaining(['user_personal']));
  });

  test('keeps organization-delegated contexts on the organization default only', async () => {
    const { db, subqueries } = createDefaultAgentsDb([selectedRow('reviewer')]);

    await getEffectiveDefaultProfileAgents(db, ORG_OWNER);

    const subWhere = renderSql(subqueries[0].where);
    expect(subWhere.sql.toLowerCase()).toContain('"owned_by_organization_id" =');
    expect(subWhere.sql.toLowerCase()).not.toContain('"owned_by_user_id"');
    expect(subWhere.params).toEqual(expect.arrayContaining([ORG_OWNER.id]));
  });

  test('returns an empty list when the default profile has no agents or does not exist', async () => {
    const withProfile = createDefaultAgentsDb([emptyAgentRow()]);
    await expect(getEffectiveDefaultProfileAgents(withProfile.db, OWNER)).resolves.toEqual([]);
    expect(withProfile.executed).toHaveLength(1);

    const noProfile = createDefaultAgentsDb([]);
    await expect(getEffectiveDefaultProfileAgents(noProfile.db, OWNER)).resolves.toEqual([]);
    expect(noProfile.executed).toHaveLength(1);
  });
});
