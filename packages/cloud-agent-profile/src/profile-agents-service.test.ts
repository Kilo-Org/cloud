import { describe, expect, test } from 'vitest';
import type { WorkerDb } from '@kilocode/db';
import { agent_environment_profile_agents, agent_environment_profiles } from '@kilocode/db/schema';
import {
  MAX_AGENT_OPTIONS_KEY_LENGTH,
  MAX_PERMISSION_PATTERN_ENTRIES,
} from '@kilocode/db/schema-types';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createLimitTestDb, TEST_PROFILE_ID } from './profile-limit-test-db';
import {
  MAX_PROFILE_AGENTS,
  createAgent,
  getProfileAgents,
  listAgentsForProfile,
  materializeAgentsForSession,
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

describe('materializeAgentsForSession', () => {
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
  const rows = [
    storedRow('reviewer', 'Reviewer'),
    storedRow('explore', 'Explore', { prompt: 'x' }),
    storedRow('general', 'General'),
  ];
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => Promise.resolve(rows),
        }),
      }),
    }),
  } as unknown as WorkerDb;

  test('omits stored agents whose id belongs to the CLI and names them', () => {
    expect(materializeAgentsForSession(rows)).toEqual({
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
    const legacyRows = [storedRow('legacy', 'Legacy', storedConfig)];
    const legacyDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => Promise.resolve(legacyRows),
          }),
        }),
      }),
    } as unknown as WorkerDb;

    expect(materializeAgentsForSession(legacyRows)).toEqual({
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
    expect(personalWhere.sql.toLowerCase()).toContain('"owned_by_organization_id" is null');
    expect(personalWhere.params).toEqual(expect.arrayContaining([TEST_PROFILE_ID, OWNER.id]));
    expect(personalWhere.params).not.toContain('user_other');
  });

  function storedAgentRow(slug: string, config: Record<string, unknown> = {}) {
    return {
      id: `agent_${slug}`,
      profile_id: TEST_PROFILE_ID,
      slug,
      name: slug,
      config,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    };
  }

  test('resolves a personal default profile and its agents in one query', async () => {
    const { db, queries } = createGetAgentsDb([
      storedAgentRow('explore', { prompt: 'x' }),
      storedAgentRow('reviewer'),
    ]);

    const agents = await getProfileAgents(db, undefined, OWNER);

    expect(agents.map(agent => ({ slug: agent.slug, config: agent.config }))).toEqual([
      { slug: 'explore', config: { prompt: 'x' } },
      { slug: 'reviewer', config: {} },
    ]);
    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(agent_environment_profile_agents);
    expect(queries[0].joinTable).toBeUndefined();
    expect((queries[0].orderBy as { name: string }).name).toBe('slug');
    const where = renderSql(queries[0].where);
    expect(where.sql.toLowerCase()).toContain('select');
    expect(where.sql.toLowerCase()).toContain('"agent_environment_profiles"."id"');
    expect(where.sql.toLowerCase()).toContain('"agent_environment_profiles"."is_default" =');
    expect(where.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(where.sql.toLowerCase()).toContain('"owned_by_organization_id" is null');
    expect(where.sql.toLowerCase()).toContain('limit 1');
    expect(where.sql.toLowerCase()).not.toContain('case when');
    expect(where.params).toEqual(expect.arrayContaining([OWNER.id]));
  });

  test('returns an empty list when no default profile exists', async () => {
    const { db, queries } = createGetAgentsDb([]);

    await expect(getProfileAgents(db, undefined, OWNER)).resolves.toEqual([]);
    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(agent_environment_profile_agents);
  });

  test('organization default lookup prefers the personal default in one scalar subquery', async () => {
    const { db, queries } = createGetAgentsDb([storedAgentRow('reviewer')]);

    const agents = await getProfileAgents(db, undefined, ORG_OWNER, {
      personalUserId: 'user_personal',
    });

    expect(agents.map(agent => agent.slug)).toEqual(['reviewer']);
    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(agent_environment_profile_agents);
    const where = renderSql(queries[0].where);
    expect(where.sql.toLowerCase()).toContain('select');
    expect(where.sql.toLowerCase()).toContain('"owned_by_organization_id" =');
    expect(where.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(where.sql.toLowerCase()).toContain('case when');
    expect(where.sql.toLowerCase()).toContain('then 0');
    expect(where.sql.toLowerCase()).toContain('limit 1');
    expect(where.params).toEqual(expect.arrayContaining([ORG_OWNER.id, 'user_personal']));
  });

  test('organization default lookup without personal access reads only the organization default', async () => {
    const { db, queries } = createGetAgentsDb([storedAgentRow('reviewer')]);

    await getProfileAgents(db, undefined, ORG_OWNER);

    expect(queries).toHaveLength(1);
    const where = renderSql(queries[0].where);
    expect(where.sql.toLowerCase()).toContain('"owned_by_organization_id" =');
    expect(where.sql.toLowerCase()).toContain('"owned_by_user_id" is null');
    expect(where.sql.toLowerCase()).not.toContain('case when');
    expect(where.params).toEqual(expect.arrayContaining([ORG_OWNER.id]));
  });

  test('organization-scoped access ignores an empty personal user id', async () => {
    const { db, queries } = createGetAgentsDb([storedAgentRow('reviewer')]);

    await getProfileAgents(db, undefined, ORG_OWNER, { personalUserId: '' });

    expect(queries).toHaveLength(1);
    const where = renderSql(queries[0].where);
    expect(where.sql.toLowerCase()).toContain('"owned_by_organization_id" =');
    expect(where.sql.toLowerCase()).toContain('"owned_by_user_id" is null');
    expect(where.sql.toLowerCase()).not.toContain('case when');
    expect(where.params).toEqual(expect.arrayContaining([ORG_OWNER.id]));
    expect(where.params).not.toContain('');
  });

  test('organization-scoped access excludes the personal default when includePersonalDefault is false', async () => {
    const { db, queries } = createGetAgentsDb([storedAgentRow('reviewer')]);

    await getProfileAgents(db, undefined, ORG_OWNER, {
      personalUserId: 'user_personal',
      includePersonalDefault: false,
    });

    expect(queries).toHaveLength(1);
    const where = renderSql(queries[0].where);
    expect(where.sql.toLowerCase()).toContain('"owned_by_organization_id" =');
    expect(where.sql.toLowerCase()).toContain('"owned_by_user_id" is null');
    expect(where.sql.toLowerCase()).not.toContain('case when');
    expect(where.params).toEqual(expect.arrayContaining([ORG_OWNER.id]));
    expect(where.params).not.toContain('user_personal');
  });
});
