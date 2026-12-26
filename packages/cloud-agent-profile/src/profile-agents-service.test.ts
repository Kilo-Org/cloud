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
  getAgentsForSession,
  getEffectiveProfileAgents,
  listAgentsForProfile,
  type AgentCreateInput,
} from './profile-agents-service';
import type { ProfileOwner } from './types';

const OWNER: ProfileOwner = { type: 'user', id: 'user_test' };
const ORG_ID = '22222222-2222-4222-8222-222222222222';

function agentInput(slug: string): AgentCreateInput {
  return { slug, name: slug, config: {} };
}

type EffectiveProfileQuery = {
  selection: Record<string, unknown>;
  table: unknown;
  where?: unknown;
  orderBy?: unknown;
  limit?: unknown;
};

type EffectiveProfileOuterQuery = {
  selection: Record<string, unknown>;
  cte: { name: string; query: EffectiveProfileQuery };
  table: unknown;
  leftJoin?: { table: unknown; condition: unknown };
  orderBy?: unknown;
};

type EffectiveProfileTestRow =
  | {
      profileId: string;
      ownerType: 'user' | 'organization';
      agent: ReturnType<typeof storedAgentRow>;
    }
  | { profileId: string; ownerType: 'user' | 'organization'; agent: null };

function storedAgentRow(slug: string, profileId = TEST_PROFILE_ID) {
  return {
    id: `agent-${slug}`,
    profile_id: profileId,
    slug,
    name: slug,
    config: {},
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
}

function createEffectiveProfileAgentsTestDb(rows: EffectiveProfileTestRow[]) {
  const queries = {
    inner: [] as EffectiveProfileQuery[],
    outer: [] as EffectiveProfileOuterQuery[],
    withCalls: 0,
  };
  const db = {
    $with(name: string) {
      return {
        as(query: EffectiveProfileQuery) {
          return { name, query };
        },
      };
    },
    select(selection: Record<string, unknown>) {
      const entry: EffectiveProfileQuery = { selection, table: null };
      queries.inner.push(entry);
      const query = {
        from(table: unknown) {
          entry.table = table;
          return query;
        },
        where(condition: unknown) {
          entry.where = condition;
          return query;
        },
        orderBy(condition: unknown) {
          entry.orderBy = condition;
          return query;
        },
        limit(condition: unknown) {
          entry.limit = condition;
          return query;
        },
      };
      return query;
    },
    with(cte: { name: string; query: EffectiveProfileQuery }) {
      queries.withCalls += 1;
      return {
        select(selection: Record<string, unknown>) {
          const entry: EffectiveProfileOuterQuery = {
            selection,
            cte,
            table: null,
          };
          queries.outer.push(entry);
          const query = {
            from(table: unknown) {
              entry.table = table;
              return query;
            },
            leftJoin(table: unknown, condition: unknown) {
              entry.leftJoin = { table, condition };
              return query;
            },
            orderBy(condition: unknown) {
              entry.orderBy = condition;
              return Promise.resolve(rows);
            },
          };
          return query;
        },
      };
    },
  } as unknown as WorkerDb;
  return { db, queries };
}

function renderedFragment(fragment: unknown): { sql: string; params: unknown[] } {
  const rendered = new PgDialect().sqlToQuery(fragment as SQL);
  return { sql: rendered.sql.toLowerCase(), params: rendered.params };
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

describe('getEffectiveProfileAgents', () => {
  test('resolves an explicit profile and its agents in one CTE read ordered by slug', async () => {
    const { db, queries } = createEffectiveProfileAgentsTestDb([
      { profileId: TEST_PROFILE_ID, ownerType: 'organization', agent: storedAgentRow('helper') },
      {
        profileId: TEST_PROFILE_ID,
        ownerType: 'organization',
        agent: storedAgentRow('reviewer'),
      },
    ]);

    const result = await getEffectiveProfileAgents(db, {
      userId: 'user_test',
      organizationId: ORG_ID,
      profileId: TEST_PROFILE_ID,
    });

    expect(result).toEqual({
      profileId: TEST_PROFILE_ID,
      ownerType: 'organization',
      agents: [
        expect.objectContaining({ slug: 'helper', config: {} }),
        expect.objectContaining({ slug: 'reviewer', config: {} }),
      ],
    });

    expect(queries.withCalls).toBe(1);
    expect(queries.inner).toHaveLength(1);
    expect(queries.outer).toHaveLength(1);
    const inner = queries.inner[0];
    const outer = queries.outer[0];
    if (!inner || !outer) throw new Error('expected one query');
    expect(inner.table).toBe(agent_environment_profiles);
    expect(inner.limit).toBe(1);
    const where = renderedFragment(inner.where);
    expect(where.sql).toContain('"id" =');
    expect(where.sql).toContain('"owned_by_organization_id"');
    expect(where.sql).toContain(' or ');
    expect(where.params).toEqual(expect.arrayContaining([TEST_PROFILE_ID, ORG_ID, 'user_test']));
    expect(outer.cte.name).toBe('effective_profile');
    expect(outer.table).toBe(outer.cte);
    expect(outer.leftJoin?.table).toBe(agent_environment_profile_agents);
    expect(renderedFragment(outer.orderBy).sql).toContain('"slug"');
  });

  test('resolves the default profile with personal default precedence in one CTE read', async () => {
    const personalProfileId = '33333333-3333-4333-8333-333333333333';
    const { db, queries } = createEffectiveProfileAgentsTestDb([
      {
        profileId: personalProfileId,
        ownerType: 'user',
        agent: storedAgentRow('reviewer', personalProfileId),
      },
    ]);

    const result = await getEffectiveProfileAgents(db, {
      userId: 'user_test',
      organizationId: ORG_ID,
    });

    expect(result.profileId).toBe(personalProfileId);
    expect(result.ownerType).toBe('user');
    expect(result.agents.map(agent => agent.slug)).toEqual(['reviewer']);

    const inner = queries.inner[0];
    if (!inner) throw new Error('expected one query');
    const where = renderedFragment(inner.where);
    expect(where.sql).toContain('"is_default" =');
    expect(where.sql).toContain('"owned_by_user_id"');
    expect(where.sql).toContain('"owned_by_organization_id"');
    expect(where.sql).toContain(' or ');
    const orderBy = renderedFragment(inner.orderBy);
    expect(orderBy.sql).toContain('case when');
    expect(orderBy.sql).toContain('then 0');
  });

  test('excludes personal profiles and defaults for organization-delegated credentials', async () => {
    const { db, queries } = createEffectiveProfileAgentsTestDb([
      { profileId: TEST_PROFILE_ID, ownerType: 'organization', agent: storedAgentRow('org-agent') },
    ]);

    const result = await getEffectiveProfileAgents(db, {
      userId: 'user_test',
      organizationId: ORG_ID,
      includePersonal: false,
    });

    expect(result.profileId).toBe(TEST_PROFILE_ID);
    expect(result.ownerType).toBe('organization');
    expect(result.agents.map(agent => agent.slug)).toEqual(['org-agent']);

    const inner = queries.inner[0];
    if (!inner) throw new Error('expected one query');
    const where = renderedFragment(inner.where);
    expect(where.sql).toContain('"owned_by_organization_id"');
    expect(where.sql).not.toContain('"owned_by_user_id"');
    expect(where.sql).not.toContain(' or ');
    expect(where.params).toEqual(expect.arrayContaining([ORG_ID]));
    expect(where.params).not.toContain('user_test');
  });

  test('uses only the personal owner in personal context', async () => {
    const { db, queries } = createEffectiveProfileAgentsTestDb([
      { profileId: TEST_PROFILE_ID, ownerType: 'user', agent: storedAgentRow('personal-agent') },
    ]);

    const result = await getEffectiveProfileAgents(db, { userId: 'user_test' });

    expect(result.ownerType).toBe('user');
    const inner = queries.inner[0];
    if (!inner) throw new Error('expected one query');
    const where = renderedFragment(inner.where);
    expect(where.sql).toContain('"owned_by_user_id"');
    expect(where.sql).not.toContain('"owned_by_organization_id"');
    expect(where.params).not.toContain(ORG_ID);
  });

  test('returns an empty profile when no default exists', async () => {
    const { db } = createEffectiveProfileAgentsTestDb([]);

    await expect(getEffectiveProfileAgents(db, { userId: 'user_test' })).resolves.toEqual({
      profileId: null,
      ownerType: null,
      agents: [],
    });
  });

  test('throws NOT_FOUND for a missing or out-of-scope explicit profile', async () => {
    const { db } = createEffectiveProfileAgentsTestDb([]);

    await expect(
      getEffectiveProfileAgents(db, {
        userId: 'user_test',
        organizationId: ORG_ID,
        profileId: TEST_PROFILE_ID,
        includePersonal: false,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Profile not found' });
  });

  test('returns a profile with no agents when the LEFT JOIN has no agent row', async () => {
    const { db } = createEffectiveProfileAgentsTestDb([
      { profileId: TEST_PROFILE_ID, ownerType: 'user', agent: null },
    ]);

    await expect(
      getEffectiveProfileAgents(db, { userId: 'user_test', profileId: TEST_PROFILE_ID })
    ).resolves.toEqual({ profileId: TEST_PROFILE_ID, ownerType: 'user', agents: [] });
  });
});
