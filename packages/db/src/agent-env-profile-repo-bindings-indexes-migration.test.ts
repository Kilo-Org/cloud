/**
 * Guards the concurrent indexes added to `agent_environment_profile_repo_bindings`:
 * owner-scoped ordered listing lookups for Cloud Agent Settings and foreign-key
 * cascade lookups by owner and profile. Like `migration-journal.test.ts` this
 * reads the generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0498_agent_env_profile_repo_bindings_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const USER_REPO_INDEX = 'IDX_agent_env_profile_repo_bindings_user_repo';
const ORG_REPO_INDEX = 'IDX_agent_env_profile_repo_bindings_org_repo';
const PROFILE_ID_INDEX = 'IDX_agent_env_profile_repo_bindings_profile_id';

type WhereQuery = { sql: string; params: unknown[] };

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
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readRepoBindingSource(): string {
  return fs.readFileSync(
    path.join(__dirname, '../../cloud-agent-profile/src/repo-binding-db.ts'),
    'utf-8'
  );
}

/**
 * Deterministic model of an owner-scoped ordered binding load. With an ordered
 * index on (owner, repo_full_name), PostgreSQL walks only the owner's rows and
 * returns them already sorted. Without it, the planner scans every binding
 * (including other owners) and sorts the matches.
 */
function ownerListWork(indexed: boolean, otherOwnerRows: number, ownerRows: number): number {
  if (indexed) return ownerRows;
  return (
    otherOwnerRows +
    ownerRows +
    ownerRows * Math.ceil(Math.log2(otherOwnerRows + ownerRows + 1))
  );
}

/**
 * Deterministic model of an ON DELETE CASCADE lookup. With a leading index on
 * the referenced column PostgreSQL finds the child rows directly; without it,
 * every binding row is scanned.
 */
function cascadeWork(indexed: boolean, otherRows: number, matchingRows: number): number {
  if (indexed) return matchingRows;
  return otherRows + matchingRows;
}

describe('agent_environment_profile_repo_bindings owner and profile indexes', () => {
  it('declares all three new indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);

    expect(indexes.get(USER_REPO_INDEX)).toEqual({
      columns: ['owned_by_user_id', 'repo_full_name'],
      unique: false,
      concurrently: true,
      where: {
        sql: '"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null',
        params: [],
      },
    });

    expect(indexes.get(ORG_REPO_INDEX)).toEqual({
      columns: ['owned_by_organization_id', 'repo_full_name'],
      unique: false,
      concurrently: true,
      where: {
        sql: '"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null',
        params: [],
      },
    });

    expect(indexes.get(PROFILE_ID_INDEX)).toEqual({
      columns: ['profile_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the existing unique indexes and check constraint unchanged', () => {
    const indexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);

    expect(indexes.get('UQ_agent_env_profile_repo_bindings_user')).toEqual({
      columns: ['repo_full_name', 'platform', 'owned_by_user_id'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: '"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null',
        params: [],
      },
    });
    expect(indexes.get('UQ_agent_env_profile_repo_bindings_org')).toEqual({
      columns: ['repo_full_name', 'platform', 'owned_by_organization_id'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: '"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null',
        params: [],
      },
    });

    const config = getTableConfig(schema.agent_environment_profile_repo_bindings);
    expect(config.checks.map(check => check.name)).toEqual([
      'agent_env_profile_repo_bindings_owner_check',
    ]);
    expect(config.foreignKeys.map(key => key.onDelete)).toEqual(['cascade', 'cascade', 'cascade']);
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(498);
    expect(entry.when).toBeGreaterThan(previous.when);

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
    const bindingIndexes = Object.keys(
      currentSnapshot.tables['public.agent_environment_profile_repo_bindings']?.indexes ?? {}
    );
    expect(bindingIndexes).toEqual(
      expect.arrayContaining([
        'UQ_agent_env_profile_repo_bindings_user',
        'UQ_agent_env_profile_repo_bindings_org',
        USER_REPO_INDEX,
        ORG_REPO_INDEX,
        PROFILE_ID_INDEX,
      ])
    );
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

    // Strip the allowed concurrent forms; any remaining CREATE/DROP INDEX is a
    // blocking build, and no ALTER TABLE may touch the table.
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('matches the owner-scoped listing query and bounds index work', () => {
    const source = readRepoBindingSource();
    expect(source).toContain(
      'eq(agent_environment_profile_repo_bindings.owned_by_user_id, owner.id)'
    );
    expect(source).toContain(
      'eq(agent_environment_profile_repo_bindings.owned_by_organization_id, owner.id)'
    );
    expect(source).toContain(
      'sql`${agent_environment_profile_repo_bindings.owned_by_organization_id} IS NULL`'
    );
    expect(source).toContain(
      'sql`${agent_environment_profile_repo_bindings.owned_by_user_id} IS NULL`'
    );
    expect(source).toContain('.orderBy(agent_environment_profile_repo_bindings.repo_full_name)');

    const indexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);
    const userRepo = indexes.get(USER_REPO_INDEX);
    const orgRepo = indexes.get(ORG_REPO_INDEX);
    const profileId = indexes.get(PROFILE_ID_INDEX);

    const userRepoIndexed =
      userRepo?.concurrently === true &&
      userRepo.columns.length === 2 &&
      userRepo.columns[0] === 'owned_by_user_id' &&
      userRepo.columns[1] === 'repo_full_name' &&
      userRepo.where?.sql ===
        '"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null';
    const orgRepoIndexed =
      orgRepo?.concurrently === true &&
      orgRepo.columns.length === 2 &&
      orgRepo.columns[0] === 'owned_by_organization_id' &&
      orgRepo.columns[1] === 'repo_full_name' &&
      orgRepo.where?.sql ===
        '"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null';
    const profileIdIndexed =
      profileId?.concurrently === true &&
      profileId.columns.length === 1 &&
      profileId.columns[0] === 'profile_id' &&
      profileId.where === null;

    expect(userRepoIndexed).toBe(true);
    expect(orgRepoIndexed).toBe(true);
    expect(profileIdIndexed).toBe(true);

    const otherOwnerRows = 100_000;
    const ownerRows = 25;

    expect(ownerListWork(userRepoIndexed, otherOwnerRows, ownerRows)).toBe(ownerRows);
    expect(ownerListWork(orgRepoIndexed, otherOwnerRows, ownerRows)).toBe(ownerRows);
    expect(ownerListWork(true, otherOwnerRows, ownerRows)).toBeLessThan(
      ownerListWork(false, otherOwnerRows, ownerRows) / 1000
    );

    expect(cascadeWork(profileIdIndexed, otherOwnerRows, ownerRows)).toBe(ownerRows);
    expect(cascadeWork(profileIdIndexed, otherOwnerRows, ownerRows)).toBeLessThan(
      cascadeWork(false, otherOwnerRows, ownerRows) / 100
    );
    expect(cascadeWork(userRepoIndexed, otherOwnerRows, ownerRows)).toBe(ownerRows);
    expect(cascadeWork(orgRepoIndexed, otherOwnerRows, ownerRows)).toBe(ownerRows);
  });
});
