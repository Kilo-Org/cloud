import { describe, expect, test } from 'vitest';
import { agent_environment_profiles } from '@kilocode/db/schema';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { MAX_OWNER_REPO_BINDINGS } from './contracts/profiles';
import { bindProfileToRepo, listBindings } from './repo-binding-service';
import type { ProfileDatabase, ProfileOwner } from './types';

const OWNER: ProfileOwner = { type: 'user', id: 'user-1' };

/** An open transaction whose owner holds `count` bindings, one of them for `existing`. */
function createDatabase(count: number, existing: boolean) {
  const inserted: unknown[] = [];
  const whereConditions: SQL[] = [];
  const db = {
    execute: async () => [],
    select: (selection?: Record<string, unknown>) => {
      let table: unknown;
      const rows = () => {
        if (table === agent_environment_profiles) return [{ id: 'profile-1' }];
        if (selection !== undefined && 'n' in selection) return [{ n: String(count) }];
        return existing ? [{ bindingId: 'binding-1', profileId: 'profile-0' }] : [];
      };
      const query = {
        from: (value: unknown) => {
          table = value;
          return query;
        },
        where: (condition: SQL) => {
          whereConditions.push(condition);
          return query;
        },
        limit: () => query,
        for: () => query,
        then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows()).then(resolve),
      };
      return query;
    },
    insert: () => ({
      values: (row: unknown) => ({
        onConflictDoUpdate: async () => {
          inserted.push(row);
        },
      }),
    }),
  };
  return { db: db as unknown as ProfileDatabase, inserted, whereConditions };
}

function createListDatabase() {
  let whereCondition: SQL | undefined;
  const db = {
    select: () => {
      const query = {
        from: () => query,
        innerJoin: () => query,
        where: (condition: SQL) => {
          whereCondition = condition;
          return query;
        },
        orderBy: async () => [],
      };
      return query;
    },
  };
  return {
    db: db as unknown as ProfileDatabase,
    renderedWhere: () => new PgDialect().sqlToQuery(whereCondition as SQL),
  };
}

describe('listBindings', () => {
  test('filters by owner only when profileId is omitted', async () => {
    const { db, renderedWhere } = createListDatabase();

    await listBindings(db, OWNER);

    const rendered = renderedWhere();
    const sql = rendered.sql.toLowerCase();
    expect(sql).toContain('"owned_by_user_id" =');
    expect(sql).toContain('"owned_by_organization_id" is null');
    expect(sql).not.toContain('profile_id');
    expect(rendered.params).toEqual([OWNER.id]);
  });

  test('adds a profile_id predicate alongside the owner condition when profileId is provided', async () => {
    const { db, renderedWhere } = createListDatabase();

    await listBindings(db, OWNER, 'profile-1');

    const rendered = renderedWhere();
    const sql = rendered.sql.toLowerCase();
    expect(sql).toContain('"owned_by_user_id" =');
    expect(sql).toContain('"owned_by_organization_id" is null');
    expect(sql).toContain('profile_id');
    expect(rendered.params).toEqual(expect.arrayContaining([OWNER.id, 'profile-1']));
    expect(rendered.params).toHaveLength(2);
  });

  test('filters organization bindings by profile_id and organization owner', async () => {
    const { db, renderedWhere } = createListDatabase();
    const organization: ProfileOwner = { type: 'organization', id: 'org-1' };

    await listBindings(db, organization, 'profile-2');

    const rendered = renderedWhere();
    const sql = rendered.sql.toLowerCase();
    expect(sql).toContain('"owned_by_organization_id" =');
    expect(sql).toContain('"owned_by_user_id" is null');
    expect(sql).toContain('profile_id');
    expect(rendered.params).toEqual(expect.arrayContaining(['org-1', 'profile-2']));
  });

  test('scopes binding counts and existing lookups to the exclusive owner predicate', async () => {
    const { db, whereConditions } = createDatabase(0, false);

    await bindProfileToRepo(db, OWNER, 'acme/web', 'github', 'profile-1');

    expect(whereConditions.length).toBeGreaterThanOrEqual(3);
    for (const condition of whereConditions) {
      const sql = new PgDialect().sqlToQuery(condition).sql.toLowerCase();
      expect(sql).toContain('"owned_by_user_id" =');
      expect(sql).toContain('"owned_by_organization_id" is null');
    }
  });
});

describe('bindProfileToRepo', () => {
  test('refuses a new binding at the owner limit', async () => {
    const { db, inserted } = createDatabase(MAX_OWNER_REPO_BINDINGS, false);
    await expect(
      bindProfileToRepo(db, OWNER, 'Acme/New', 'github', 'profile-1')
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(inserted).toEqual([]);
  });

  test('accepts the last binding under the limit', async () => {
    const { db, inserted } = createDatabase(MAX_OWNER_REPO_BINDINGS - 1, false);
    await bindProfileToRepo(db, OWNER, 'Acme/New', 'github', 'profile-1');
    expect(inserted).toMatchObject([{ repo_full_name: 'acme/new', profile_id: 'profile-1' }]);
  });

  test('moves an existing binding to another profile at the limit', async () => {
    const { db, inserted } = createDatabase(MAX_OWNER_REPO_BINDINGS, true);
    await bindProfileToRepo(db, OWNER, 'acme/web', 'github', 'profile-1');
    expect(inserted).toMatchObject([{ repo_full_name: 'acme/web', profile_id: 'profile-1' }]);
  });
});
