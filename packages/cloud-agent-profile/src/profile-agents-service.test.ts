import { describe, expect, test } from 'vitest';
import type { WorkerDb } from '@kilocode/db';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  MAX_AGENT_OPTIONS_KEY_LENGTH,
  MAX_PERMISSION_PATTERN_ENTRIES,
} from '@kilocode/db/schema-types';
import { createLimitTestDb, TEST_PROFILE_ID } from './profile-limit-test-db';
import {
  MAX_PROFILE_AGENTS,
  createAgent,
  getAgentsForSession,
  getResolvedProfileAgents,
  listAgentsForProfile,
  type AgentCreateInput,
} from './profile-agents-service';
import type { ProfileOwner } from './types';

const OWNER: ProfileOwner = { type: 'user', id: 'user_test' };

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

describe('getResolvedProfileAgents', () => {
  const DIALECT = new PgDialect();
  const USER_ID = 'user_test';
  const ORG_ID = '22222222-2222-4222-8222-222222222222';
  const NOW = '2026-01-01T00:00:00.000Z';

  function createResolveTestDb(rows: unknown[]) {
    const log = {
      executed: 0,
      leftJoins: 0,
      innerJoins: 0,
      withs: 0,
      where: [] as unknown[],
      orders: [] as unknown[],
    };
    const builder = {
      from: () => builder,
      leftJoin: () => {
        log.leftJoins++;
        return builder;
      },
      innerJoin: () => {
        log.innerJoins++;
        return builder;
      },
      where: (condition: unknown) => {
        log.where.push(condition);
        return builder;
      },
      orderBy: (order: unknown) => {
        log.orders.push(order);
        return builder;
      },
      limit: () => builder,
      then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) => {
        log.executed++;
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    const db = {
      select: () => builder,
      $with: () => ({
        as: (query: unknown) => {
          log.withs++;
          return { query };
        },
      }),
      with: () => ({
        select: () => builder,
      }),
    };
    return { db: db as unknown as WorkerDb, log };
  }

  function renderSql(value: unknown): string {
    return DIALECT.sqlToQuery(value as SQL).sql.toLowerCase();
  }

  function paramsOf(value: unknown): unknown[] {
    return DIALECT.sqlToQuery(value as SQL).params;
  }

  const agentRow = {
    profileId: TEST_PROFILE_ID,
    agentId: '33333333-3333-4333-8333-333333333333',
    slug: 'reviewer',
    name: 'Reviewer',
    config: { prompt: 'review' },
    createdAt: NOW,
    updatedAt: NOW,
  };

  test('resolves an owned explicit profile and its agents in one left-join read', async () => {
    const { db, log } = createResolveTestDb([agentRow]);

    await expect(
      getResolvedProfileAgents(db, { userId: USER_ID, profileId: TEST_PROFILE_ID })
    ).resolves.toEqual([
      {
        id: agentRow.agentId,
        slug: 'reviewer',
        name: 'Reviewer',
        config: { prompt: 'review' },
        createdAt: NOW,
        updatedAt: NOW,
      },
    ]);

    expect(log.executed).toBe(1);
    expect(log.leftJoins).toBe(1);
    expect(log.innerJoins).toBe(0);
    expect(log.withs).toBe(0);
    const where = renderSql(log.where[0]);
    expect(where).toContain('"agent_environment_profiles"."id" =');
    expect(where).toContain('owned_by_user_id');
    expect(paramsOf(log.where[0])).toEqual(expect.arrayContaining([TEST_PROFILE_ID, USER_ID]));
  });

  test('resolves an owned explicit profile with no agents to an empty list', async () => {
    const { db, log } = createResolveTestDb([
      {
        profileId: TEST_PROFILE_ID,
        agentId: null,
        slug: null,
        name: null,
        config: null,
        createdAt: null,
        updatedAt: null,
      },
    ]);

    await expect(
      getResolvedProfileAgents(db, { userId: USER_ID, profileId: TEST_PROFILE_ID })
    ).resolves.toEqual([]);
    expect(log.executed).toBe(1);
    expect(log.leftJoins).toBe(1);
  });

  test('rejects a missing or foreign explicit profile with NOT_FOUND', async () => {
    const { db, log } = createResolveTestDb([]);

    await expect(
      getResolvedProfileAgents(db, { userId: USER_ID, profileId: TEST_PROFILE_ID })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Profile not found' });
    expect(log.executed).toBe(1);
  });

  test('allows personal or organization ownership in a non-delegated org read', async () => {
    const { db, log } = createResolveTestDb([agentRow]);

    await getResolvedProfileAgents(db, {
      userId: USER_ID,
      organizationId: ORG_ID,
      profileId: TEST_PROFILE_ID,
    });

    const where = renderSql(log.where[0]);
    expect(where).toContain('owned_by_user_id');
    expect(where).toContain('owned_by_organization_id');
    expect(paramsOf(log.where[0])).toEqual(
      expect.arrayContaining([TEST_PROFILE_ID, USER_ID, ORG_ID])
    );
  });

  test('excludes personal profiles for organization-delegated credentials', async () => {
    const { db, log } = createResolveTestDb([agentRow]);

    await getResolvedProfileAgents(db, {
      userId: USER_ID,
      organizationId: ORG_ID,
      profileId: TEST_PROFILE_ID,
      includePersonal: false,
    });

    const where = renderSql(log.where[0]);
    expect(where).toContain('owned_by_organization_id');
    expect(where).not.toContain('owned_by_user_id');
    expect(paramsOf(log.where[0])).toEqual(expect.arrayContaining([TEST_PROFILE_ID, ORG_ID]));
  });

  test('resolves the effective default profile and its agents in one CTE read', async () => {
    const { db, log } = createResolveTestDb([
      {
        agentId: agentRow.agentId,
        slug: agentRow.slug,
        name: agentRow.name,
        config: agentRow.config,
        createdAt: agentRow.createdAt,
        updatedAt: agentRow.updatedAt,
      },
    ]);

    await expect(
      getResolvedProfileAgents(db, { userId: USER_ID, organizationId: ORG_ID })
    ).resolves.toEqual([
      {
        id: agentRow.agentId,
        slug: 'reviewer',
        name: 'Reviewer',
        config: { prompt: 'review' },
        createdAt: NOW,
        updatedAt: NOW,
      },
    ]);

    expect(log.executed).toBe(1);
    expect(log.withs).toBe(1);
    expect(log.innerJoins).toBe(1);
    expect(log.leftJoins).toBe(0);
    const where = renderSql(log.where[0]);
    expect(where).toContain('is_default');
    expect(where).toContain('owned_by_user_id');
    expect(where).toContain('owned_by_organization_id');
    const order = renderSql(log.orders[0]);
    expect(order).toContain('case when');
    expect(order).toContain('owned_by_user_id');
    expect(paramsOf(log.orders[0])).toContain(USER_ID);
  });

  test('resolves no default profile to an empty list without extra reads', async () => {
    const { db, log } = createResolveTestDb([]);

    await expect(
      getResolvedProfileAgents(db, { userId: USER_ID, profileId: undefined })
    ).resolves.toEqual([]);
    expect(log.executed).toBe(1);
    expect(log.withs).toBe(1);
    expect(log.innerJoins).toBe(1);
    expect(renderSql(log.where[0])).not.toContain('owned_by_organization_id');
  });

  test('default resolution for delegated org credentials reads only the organization default', async () => {
    const { db, log } = createResolveTestDb([]);

    await getResolvedProfileAgents(db, {
      userId: USER_ID,
      organizationId: ORG_ID,
      includePersonal: false,
    });

    const where = renderSql(log.where[0]);
    expect(where).toContain('is_default');
    expect(where).toContain('owned_by_organization_id');
    expect(where).not.toContain('owned_by_user_id');
    expect(paramsOf(log.where[0])).toEqual(expect.arrayContaining([true, ORG_ID]));
  });
});
