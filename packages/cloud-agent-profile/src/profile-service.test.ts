import { describe, expect, test } from 'vitest';
import type { WorkerDb } from '@kilocode/db';
import { agent_environment_profiles } from '@kilocode/db/schema';
import { SQL } from 'drizzle-orm';
import { PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/node-postgres';
import {
  applyDefaultProfile,
  getEffectiveDefaultProfileId,
  getProfileOverview,
  listProfileMetadata,
  listProfileSelectorSummaries,
  listProfiles,
  resolveEffectiveDefaultProfileId,
} from './profile-service';
import { createLimitTestDb } from './profile-limit-test-db';
import type { ProfileMetadata, ProfileOwner } from './types';

const OWNER: ProfileOwner = { type: 'user', id: 'user_test' };

type SelectQuery = {
  table: unknown;
  selection: Record<string, unknown>;
  where?: unknown;
};

function createSelectTestDb(rows: unknown[]) {
  const queries: SelectQuery[] = [];
  const db = {
    select(selection: Record<string, unknown>) {
      const entry: SelectQuery = { table: null, selection };
      const query = {
        from(table: unknown) {
          entry.table = table;
          queries.push(entry);
          return query;
        },
        where(condition: unknown) {
          entry.where = condition;
          return query;
        },
        orderBy() {
          return Promise.resolve(rows);
        },
        limit() {
          return Promise.resolve(rows);
        },
      };
      return query;
    },
  } as unknown as WorkerDb;
  return { db, queries };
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
  expect(rendered.sql.toLowerCase()).toContain('"id" =');
  expect(rendered.sql.toLowerCase()).toContain('owned_by_user_id');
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

describe('profile listing queries', () => {
  const metadataRow: ProfileMetadata = {
    id: 'profile-1',
    name: 'Alpha',
    description: null,
    isDefault: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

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
    const { db, queries } = createSelectTestDb([summaryRow]);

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
    const rendered = renderQuerySql(queries[0].selection, queries[0].table);
    expect(rendered.match(/count\(\*\)::int/g)).toHaveLength(2);
    expect(rendered).toContain(
      'where "agent_environment_profile_vars"."profile_id" = "agent_environment_profiles"."id"'
    );
    expect(rendered).toContain(
      'where "agent_environment_profile_commands"."profile_id" = "agent_environment_profiles"."id"'
    );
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
    const { db, queries } = createSelectTestDb([summaryRow]);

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
    const rendered = renderQuerySql(queries[0].selection, queries[0].table);
    expect(rendered.match(/count\(\*\)::int/g)).toHaveLength(7);
    for (const table of CHILD_TABLES) {
      expect(rendered).toContain(
        `where "${table}"."profile_id" = "agent_environment_profiles"."id"`
      );
    }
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
    const { db, queries } = createSelectTestDb([summaryRow]);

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
    const rendered = renderQuerySql(queries[0].selection, queries[0].table);
    expect(rendered.match(/count\(\*\)::int/g)).toHaveLength(7);
    for (const table of CHILD_TABLES) {
      expect(rendered).toContain(
        `where "${table}"."profile_id" = "agent_environment_profiles"."id"`
      );
    }
    expect(rendered).toContain('cli_sessions_v2');
    expect(rendered).toContain('max(coalesce("cli_sessions_v2"."last_activity_at"');
    expect(rendered).toContain(
      `where "cli_sessions_v2"."profile_id" = "agent_environment_profiles"."id"`
    );
  });

  test('getProfileOverview reports null lastUsedAt when no session uses the profile', async () => {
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
    const { db } = createSelectTestDb([summaryRow]);

    await expect(getProfileOverview(db, metadataRow.id, OWNER)).resolves.toMatchObject({
      lastUsedAt: null,
    });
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
    expect(where.sql.toLowerCase()).not.toContain('owned_by_user_id');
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
