/**
 * Guards the concurrent owner-leading and profile_id indexes on
 * `agent_environment_profile_repo_bindings`:
 * - `IDX_agent_env_profile_repo_bindings_user_repo` on
 *   `(owned_by_user_id, repo_full_name) WHERE owned_by_user_id IS NOT NULL`
 * - `IDX_agent_env_profile_repo_bindings_org_repo` on
 *   `(owned_by_organization_id, repo_full_name) WHERE owned_by_organization_id IS NOT NULL`
 * - `IDX_agent_env_profile_repo_bindings_profile_id` on `(profile_id)`
 * Like `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0496_agent_env_profile_repo_bindings_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const USER_REPO_INDEX = 'IDX_agent_env_profile_repo_bindings_user_repo';
const ORG_REPO_INDEX = 'IDX_agent_env_profile_repo_bindings_org_repo';
const PROFILE_ID_INDEX = 'IDX_agent_env_profile_repo_bindings_profile_id';

type IndexColumn = { name: string };
type ColumnIndexConfig = { order?: string; nulls?: string };

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            const indexConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
            return {
              name: typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql,
              order: indexConfig?.order ?? 'asc',
              nulls: indexConfig?.nulls ?? 'last',
            };
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? dialect.sqlToQuery(where).sql : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type BindingRow = {
  id: string;
  repo_full_name: string;
  profile_id: string;
  owned_by_user_id: string | null;
  owned_by_organization_id: string | null;
};

type IndexPlan = { columns: IndexColumn[]; where: string | null };

/**
 * Deterministic model of the Cloud Agent Settings owner-scoped list query:
 * `WHERE owned_by = $1 ORDER BY repo_full_name`. Only an index leading with the
 * owner column and with a predicate compatible with that owner can serve it;
 * otherwise PostgreSQL scans the whole table.
 */
function planOwnerBindingsLookup(
  index: IndexPlan,
  rows: BindingRow[],
  ownerColumn: 'owned_by_user_id' | 'owned_by_organization_id',
  ownerId: string
) {
  const otherOwnerColumn =
    ownerColumn === 'owned_by_user_id' ? 'owned_by_organization_id' : 'owned_by_user_id';
  const predicateCompatible =
    index.where === null ||
    (index.where.includes(ownerColumn) && !index.where.includes(otherOwnerColumn));
  if (index.columns[0]?.name !== ownerColumn || !predicateCompatible) {
    return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
  }
  const matching = rows.filter(row => row[ownerColumn] === ownerId);
  return { indexProbes: matching.length, heapFetches: matching.length, total: matching.length };
}

/**
 * Deterministic model of an `ON DELETE CASCADE` from `agent_environment_profiles`
 * into `agent_environment_profile_repo_bindings.profile_id`. Only an index
 * leading with `profile_id` without a predicate that excludes rows can serve it.
 */
function planProfileCascade(index: IndexPlan, rows: BindingRow[], profileId: string) {
  if (index.columns[0]?.name !== 'profile_id' || index.where !== null) {
    return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
  }
  const matching = rows.filter(row => row.profile_id === profileId);
  return { indexProbes: matching.length, heapFetches: matching.length, total: matching.length };
}

describe('agent environment profile repo bindings indexes', () => {
  it('declares the concurrent owner-leading and profile_id indexes', () => {
    const indexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);

    expect(indexes.get(USER_REPO_INDEX)).toEqual({
      columns: [
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last' },
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: `"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null`,
    });
    expect(indexes.get(ORG_REPO_INDEX)).toEqual({
      columns: [
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last' },
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: `"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null`,
    });
    expect(indexes.get(PROFILE_ID_INDEX)).toEqual({
      columns: [{ name: 'profile_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps existing indexes, columns, foreign keys and checks unchanged', () => {
    const indexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);
    expect([...indexes.keys()]).toEqual([
      'UQ_agent_env_profile_repo_bindings_user',
      'UQ_agent_env_profile_repo_bindings_org',
      USER_REPO_INDEX,
      ORG_REPO_INDEX,
      PROFILE_ID_INDEX,
    ]);
    expect(indexes.get('UQ_agent_env_profile_repo_bindings_user')).toEqual({
      columns: [
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
        { name: 'platform', order: 'asc', nulls: 'last' },
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last' },
      ],
      unique: true,
      concurrently: undefined,
      where: `"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null`,
    });
    expect(indexes.get('UQ_agent_env_profile_repo_bindings_org')).toEqual({
      columns: [
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
        { name: 'platform', order: 'asc', nulls: 'last' },
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last' },
      ],
      unique: true,
      concurrently: undefined,
      where: `"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null`,
    });

    const tableConfig = getTableConfig(schema.agent_environment_profile_repo_bindings);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'id',
      'repo_full_name',
      'platform',
      'profile_id',
      'owned_by_organization_id',
      'owned_by_user_id',
      'created_at',
    ]);
    expect(tableConfig.columns.find(column => column.primary)?.name).toBe('id');
    expect(tableConfig.foreignKeys.map(foreignKey => foreignKey.getName()).sort()).toEqual([
      'agent_environment_profile_repo_bindings_owned_by_organization_id_organizations_id_fk',
      'agent_environment_profile_repo_bindings_owned_by_user_id_kilocode_users_id_fk',
      'agent_environment_profile_repo_bindings_profile_id_agent_environment_profiles_id_fk',
    ]);
    expect(tableConfig.checks.map(check => check.name)).toEqual([
      'agent_env_profile_repo_bindings_owner_check',
    ]);
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(496);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0495_web_session_revoked_sessions_kilo_user_id_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(
          migrationsDir,
          'meta',
          `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
        ),
        'utf-8'
      )
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const bindingIndexes =
      currentSnapshot.tables['public.agent_environment_profile_repo_bindings']?.indexes;
    expect(bindingIndexes[USER_REPO_INDEX]).toEqual({
      name: USER_REPO_INDEX,
      columns: [
        { expression: 'owned_by_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'repo_full_name', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      where: `"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null`,
      with: {},
    });
    expect(bindingIndexes[ORG_REPO_INDEX]).toEqual({
      name: ORG_REPO_INDEX,
      columns: [
        { expression: 'owned_by_organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'repo_full_name', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      where: `"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null`,
      with: {},
    });
    expect(bindingIndexes[PROFILE_ID_INDEX]).toEqual({
      name: PROFILE_ID_INDEX,
      columns: [{ expression: 'profile_id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');

    const snapshotPath = path.join(
      migrationsDir,
      'meta',
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents -- drizzle-kit API types
    const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string } = JSON.parse(
      fs.readFileSync(snapshotPath, 'utf-8')
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema, latestSnapshot.id);
    const pending = await generateMigration(latestSnapshot, currentSchema);

    expect(pending).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_REPO_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${USER_REPO_INDEX}" ON "agent_environment_profile_repo_bindings" USING btree ("owned_by_user_id","repo_full_name") WHERE "agent_environment_profile_repo_bindings"."owned_by_user_id" is not null;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_REPO_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_REPO_INDEX}" ON "agent_environment_profile_repo_bindings" USING btree ("owned_by_organization_id","repo_full_name") WHERE "agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${PROFILE_ID_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${PROFILE_ID_INDEX}" ON "agent_environment_profile_repo_bindings" USING btree ("profile_id");`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('serves owner-scoped bindings lists and profile cascades via the new indexes, not sequential scans', () => {
    const rows: BindingRow[] = [];
    for (let owner = 0; owner < 10; owner++) {
      for (let binding = 0; binding < 500; binding++) {
        rows.push({
          id: `binding-${owner}-${binding}`,
          repo_full_name: `acme/repo-${binding}`,
          profile_id: `profile-${binding % 50}`,
          owned_by_user_id: owner % 2 === 0 ? `user-${owner}` : null,
          owned_by_organization_id: owner % 2 === 1 ? `org-${owner}` : null,
        });
      }
    }

    const indexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);
    const plans = [...indexes.entries()].map(([name, index]) => ({ name, ...index }));
    expect(rows).toHaveLength(5000);

    const userPlans = plans.map(plan => ({
      name: plan.name,
      work: planOwnerBindingsLookup(plan, rows, 'owned_by_user_id', 'user-4'),
    }));
    const bestUser = userPlans.sort((a, b) => a.work.total - b.work.total)[0];
    expect(bestUser?.work).toEqual({ indexProbes: 500, heapFetches: 500, total: 500 });
    expect(
      userPlans
        .filter(candidate => candidate.work.total < rows.length)
        .map(candidate => candidate.name)
    ).toContain(USER_REPO_INDEX);

    const orgPlans = plans.map(plan => ({
      name: plan.name,
      work: planOwnerBindingsLookup(plan, rows, 'owned_by_organization_id', 'org-3'),
    }));
    const bestOrg = orgPlans.sort((a, b) => a.work.total - b.work.total)[0];
    expect(bestOrg?.work).toEqual({ indexProbes: 500, heapFetches: 500, total: 500 });
    expect(
      orgPlans
        .filter(candidate => candidate.work.total < rows.length)
        .map(candidate => candidate.name)
    ).toContain(ORG_REPO_INDEX);

    const profilePlans = plans.map(plan => ({
      name: plan.name,
      work: planProfileCascade(plan, rows, 'profile-7'),
    }));
    const bestProfile = profilePlans.sort((a, b) => a.work.total - b.work.total)[0];
    expect(bestProfile?.work).toEqual({ indexProbes: 100, heapFetches: 100, total: 100 });
    expect(
      profilePlans
        .filter(candidate => candidate.work.total < rows.length)
        .map(candidate => candidate.name)
    ).toContain(PROFILE_ID_INDEX);

    for (const [ownerColumn, ownerId] of [
      ['owned_by_user_id', 'user-4'],
      ['owned_by_organization_id', 'org-3'],
    ] as const) {
      const best = Math.min(
        ...plans.map(plan => planOwnerBindingsLookup(plan, rows, ownerColumn, ownerId).total)
      );
      expect(best).toBeLessThan(rows.length / 5);
    }
    const bestCascade = Math.min(
      ...plans.map(plan => planProfileCascade(plan, rows, 'profile-7').total)
    );
    expect(bestCascade).toBeLessThan(rows.length / 5);
  });
});
