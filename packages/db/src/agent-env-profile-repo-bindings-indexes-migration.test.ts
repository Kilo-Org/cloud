/**
 * Guards the owner-leading and foreign-key indexes on
 * `agent_environment_profile_repo_bindings`. Like
 * `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0493_agent_env_profile_repo_bindings_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const USER_INDEX = 'IDX_agent_env_profile_repo_bindings_user';
const ORG_INDEX = 'IDX_agent_env_profile_repo_bindings_org';
const PROFILE_INDEX = 'IDX_agent_env_profile_repo_bindings_profile_id';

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

type SyntheticBinding = {
  owned_by_user_id: string | null;
  owned_by_organization_id: string | null;
  profile_id: string;
  repo_full_name: string;
};

function planWork(
  index: { columns: { name: string }[] } | undefined,
  rows: SyntheticBinding[],
  lookup:
    | { kind: 'user'; owned_by_user_id: string }
    | { kind: 'org'; owned_by_organization_id: string }
    | { kind: 'profile'; profile_id: string }
) {
  const [first, second] = index?.columns ?? [];
  const entries = rows.length;
  if (!first) return { scanned: entries * 2, sorted: entries };

  if (lookup.kind === 'user' && first.name === 'owned_by_user_id') {
    const matching = rows.filter(row => row.owned_by_user_id === lookup.owned_by_user_id).length;
    return { scanned: matching, sorted: second?.name === 'repo_full_name' ? 0 : matching };
  }
  if (lookup.kind === 'org' && first.name === 'owned_by_organization_id') {
    const matching = rows.filter(
      row => row.owned_by_organization_id === lookup.owned_by_organization_id
    ).length;
    return { scanned: matching, sorted: second?.name === 'repo_full_name' ? 0 : matching };
  }
  if (lookup.kind === 'profile' && first.name === 'profile_id') {
    const matching = rows.filter(row => row.profile_id === lookup.profile_id).length;
    return { scanned: matching, sorted: 0 };
  }
  return { scanned: entries, sorted: entries };
}

describe('agent environment profile repo bindings indexes', () => {
  it('declares owner-leading partial indexes and a profile_id index concurrently', () => {
    const indexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);
    expect(indexes.get(USER_INDEX)).toEqual({
      columns: [
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last' },
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: '"agent_environment_profile_repo_bindings"."owned_by_user_id" is not null',
    });
    expect(indexes.get(ORG_INDEX)).toEqual({
      columns: [
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last' },
        { name: 'repo_full_name', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: '"agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null',
    });
    expect(indexes.get(PROFILE_INDEX)).toEqual({
      columns: [{ name: 'profile_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the existing unique indexes and owner check unchanged', () => {
    const tableConfig = getTableConfig(schema.agent_environment_profile_repo_bindings);
    expect(tableConfig.indexes.map(index => index.config.name)).toEqual([
      'UQ_agent_env_profile_repo_bindings_user',
      'UQ_agent_env_profile_repo_bindings_org',
      USER_INDEX,
      ORG_INDEX,
      PROFILE_INDEX,
    ]);
    const userUnique = indexDefinitions(schema.agent_environment_profile_repo_bindings).get(
      'UQ_agent_env_profile_repo_bindings_user'
    );
    expect(userUnique?.unique).toBe(true);
    expect(userUnique?.columns.map(column => column.name)).toEqual([
      'repo_full_name',
      'platform',
      'owned_by_user_id',
    ]);
    const orgUnique = indexDefinitions(schema.agent_environment_profile_repo_bindings).get(
      'UQ_agent_env_profile_repo_bindings_org'
    );
    expect(orgUnique?.unique).toBe(true);
    expect(orgUnique?.columns.map(column => column.name)).toEqual([
      'repo_full_name',
      'platform',
      'owned_by_organization_id',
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
    expect(entry.idx).toBe(493);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0492_organizations_active_oss_sponsorship_name_index');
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
    const snapshotIndexes =
      currentSnapshot.tables['public.agent_environment_profile_repo_bindings']?.indexes;
    expect(snapshotIndexes?.[USER_INDEX]).toMatchObject({
      columns: [
        { expression: 'owned_by_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'repo_full_name', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
    });
    expect(snapshotIndexes?.[ORG_INDEX]).toMatchObject({
      columns: [
        { expression: 'owned_by_organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'repo_full_name', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
    });
    expect(snapshotIndexes?.[PROFILE_INDEX]).toMatchObject({
      columns: [{ expression: 'profile_id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      concurrently: true,
      method: 'btree',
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX}" ON "agent_environment_profile_repo_bindings" USING btree ("owned_by_user_id","repo_full_name") WHERE "agent_environment_profile_repo_bindings"."owned_by_user_id" is not null;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX}" ON "agent_environment_profile_repo_bindings" USING btree ("owned_by_organization_id","repo_full_name") WHERE "agent_environment_profile_repo_bindings"."owned_by_organization_id" is not null;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${PROFILE_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${PROFILE_INDEX}" ON "agent_environment_profile_repo_bindings" USING btree ("profile_id");`,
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

  it('avoids full-table scans for owner listings and profile cascade lookups', () => {
    const rows: SyntheticBinding[] = [];
    for (let owner = 0; owner < 20; owner++) {
      for (let binding = 0; binding < 50; binding++) {
        rows.push({
          owned_by_user_id: `user-${owner}`,
          owned_by_organization_id: null,
          profile_id: `profile-${owner}`,
          repo_full_name: `org/repo-${binding}`,
        });
        rows.push({
          owned_by_user_id: null,
          owned_by_organization_id: `org-${owner}`,
          profile_id: `profile-${owner}`,
          repo_full_name: `org/repo-${binding}`,
        });
      }
    }
    expect(rows).toHaveLength(2000);

    const indexes = indexDefinitions(schema.agent_environment_profile_repo_bindings);
    const userIndex = indexes.get(USER_INDEX);
    const orgIndex = indexes.get(ORG_INDEX);
    const profileIndex = indexes.get(PROFILE_INDEX);
    if (!userIndex || !orgIndex || !profileIndex) {
      throw new Error('missing agent environment profile repo bindings indexes');
    }

    const userLookup = { kind: 'user' as const, owned_by_user_id: 'user-7' };
    const orgLookup = { kind: 'org' as const, owned_by_organization_id: 'org-7' };
    const profileLookup = { kind: 'profile' as const, profile_id: 'profile-7' };
    const legacyUser = indexDefinitions(schema.agent_environment_profile_repo_bindings).get(
      'UQ_agent_env_profile_repo_bindings_user'
    );
    const legacyOrg = indexDefinitions(schema.agent_environment_profile_repo_bindings).get(
      'UQ_agent_env_profile_repo_bindings_org'
    );

    expect(planWork(userIndex, rows, userLookup)).toEqual({ scanned: 50, sorted: 0 });
    expect(planWork(orgIndex, rows, orgLookup)).toEqual({ scanned: 50, sorted: 0 });
    expect(planWork(profileIndex, rows, profileLookup)).toEqual({ scanned: 100, sorted: 0 });
    expect(planWork(legacyUser, rows, userLookup).scanned).toBe(2000);
    expect(planWork(legacyOrg, rows, orgLookup).scanned).toBe(2000);
    expect(planWork(undefined, rows, profileLookup).scanned).toBe(4000);
  });
});
