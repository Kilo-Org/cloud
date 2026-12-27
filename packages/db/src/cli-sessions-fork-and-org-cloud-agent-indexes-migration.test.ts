/**
 * Guards the concurrent partial indexes on cli_sessions and cli_sessions_v2:
 * - `IDX_cli_sessions_kilo_user_forks` on `cli_sessions (kilo_user_id)`
 *   `WHERE "cli_sessions"."is_fork" = true`
 * - `IDX_cli_sessions_org_cloud_agent` on `cli_sessions (organization_id)`
 *   `WHERE "cli_sessions"."cloud_agent_session_id" IS NOT NULL`
 * - `IDX_cli_sessions_v2_org_cloud_agent` on `cli_sessions_v2 (organization_id)`
 *   `WHERE "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL`
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0584_cli_sessions_fork_and_org_cloud_agent_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

const FORK_INDEX = 'IDX_cli_sessions_kilo_user_forks';
const CLI_ORG_INDEX = 'IDX_cli_sessions_org_cloud_agent';
const V2_ORG_INDEX = 'IDX_cli_sessions_v2_org_cloud_agent';

const FORK_PREDICATE = `"cli_sessions"."is_fork" = true`;
const CLI_ORG_PREDICATE = `"cli_sessions"."cloud_agent_session_id" IS NOT NULL`;
const V2_ORG_PREDICATE = `"cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL`;

type DeclaredIndex = {
  columns: string[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name ?? '',
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as { sql: string; params: unknown[] }) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type SessionRow = {
  kilo_user_id: string;
  organization_id: string | null;
  cloud_agent_session_id: string | null;
  is_fork: boolean;
};

/**
 * Deterministic structural work model. With the matching partial indexes, the
 * per-owner fork count and organization Cloud Agent probes visit only matching
 * rows; without them they scan every row in the table.
 */
function sessionWork(
  cliIndexes: Map<string, DeclaredIndex>,
  v2Indexes: Map<string, DeclaredIndex>,
  rows: SessionRow[],
  kiloUserId: string,
  organizationId: string
): { forkCount: number; cliOrgProbe: number; v2OrgProbe: number } {
  const hasForkIndex =
    cliIndexes.get(FORK_INDEX)?.concurrently === true &&
    cliIndexes.get(FORK_INDEX)?.where?.sql === FORK_PREDICATE &&
    cliIndexes.get(FORK_INDEX)?.columns.join(',') === 'kilo_user_id';
  const hasCliOrgIndex =
    cliIndexes.get(CLI_ORG_INDEX)?.concurrently === true &&
    cliIndexes.get(CLI_ORG_INDEX)?.where?.sql === CLI_ORG_PREDICATE &&
    cliIndexes.get(CLI_ORG_INDEX)?.columns.join(',') === 'organization_id';
  const hasV2OrgIndex =
    v2Indexes.get(V2_ORG_INDEX)?.concurrently === true &&
    v2Indexes.get(V2_ORG_INDEX)?.where?.sql === V2_ORG_PREDICATE &&
    v2Indexes.get(V2_ORG_INDEX)?.columns.join(',') === 'organization_id';

  const forkMatches = rows.filter(row => row.kilo_user_id === kiloUserId && row.is_fork).length;
  const cliOrgMatches = rows.filter(
    row => row.organization_id === organizationId && row.cloud_agent_session_id !== null
  ).length;
  const v2OrgMatches = rows.filter(
    row => row.organization_id === organizationId && row.cloud_agent_session_id !== null
  ).length;

  return {
    forkCount: hasForkIndex ? forkMatches : rows.length,
    cliOrgProbe: hasCliOrgIndex ? cliOrgMatches : rows.length,
    v2OrgProbe: hasV2OrgIndex ? v2OrgMatches : rows.length,
  };
}

describe('cli_sessions fork and organization cloud-agent partial indexes', () => {
  it('declares all three partial indexes as concurrent on the expected columns', () => {
    const cliIndexes = indexDefinitions(schema.cliSessions);
    const v2Indexes = indexDefinitions(schema.cli_sessions_v2);

    expect(cliIndexes.get(FORK_INDEX)).toEqual({
      columns: ['kilo_user_id'],
      unique: false,
      concurrently: true,
      where: { sql: FORK_PREDICATE, params: [] },
    });
    expect(cliIndexes.get(CLI_ORG_INDEX)).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: true,
      where: { sql: CLI_ORG_PREDICATE, params: [] },
    });
    expect(v2Indexes.get(V2_ORG_INDEX)).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: true,
      where: { sql: V2_ORG_PREDICATE, params: [] },
    });
  });

  it('keeps existing cli_sessions indexes, primary key, and foreign keys unchanged', () => {
    const cliIndexes = indexDefinitions(schema.cliSessions);
    expect([...cliIndexes.keys()]).toEqual([
      'IDX_cli_sessions_kilo_user_id',
      FORK_INDEX,
      'IDX_cli_sessions_created_at',
      'IDX_cli_sessions_updated_at',
      'IDX_cli_sessions_organization_id',
      CLI_ORG_INDEX,
      'IDX_cli_sessions_user_updated',
      'IDX_cli_sessions_user_created',
      'idx_cli_sessions_forked_from',
      'idx_cli_sessions_parent_session_id',
    ]);
    expect(cliIndexes.get('IDX_cli_sessions_kilo_user_id')).toEqual({
      columns: ['kilo_user_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(cliIndexes.get('IDX_cli_sessions_organization_id')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(cliIndexes.get('IDX_cli_sessions_user_created')).toEqual({
      columns: ['kilo_user_id', 'created_at'],
      unique: false,
      concurrently: true,
      where: null,
    });

    const tableConfig = getTableConfig(schema.cliSessions);
    expect(tableConfig.columns.find(column => column.name === 'session_id')?.primary).toBe(true);
    expect(tableConfig.foreignKeys.length).toBeGreaterThan(0);
  });

  it('keeps existing cli_sessions_v2 organization and standalone indexes unchanged', () => {
    const v2Indexes = indexDefinitions(schema.cli_sessions_v2);
    expect(v2Indexes.get('IDX_cli_sessions_v2_organization_id')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(v2Indexes.get('IDX_cli_sessions_v2_standalone_organization')?.where?.sql).toBe(
      `"cli_sessions_v2"."cloud_agent_worktree_id" IS NULL AND "cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL`
    );
    expect(v2Indexes.get(V2_ORG_INDEX)?.where?.sql).not.toBe(
      v2Indexes.get('IDX_cli_sessions_v2_standalone_organization')?.where?.sql
    );
    expect(v2Indexes.has('IDX_cli_sessions_v2_organization_id')).toBe(true);
  });

  it('links the generated snapshot to the previous migration and records all three indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(584);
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
      tables: Record<
        string,
        { indexes: Record<string, { where?: string; concurrently?: boolean }> }
      >;
    };

    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const cliIndexes = currentSnapshot.tables['public.cli_sessions']?.indexes ?? {};
    const v2Indexes = currentSnapshot.tables['public.cli_sessions_v2']?.indexes ?? {};
    expect(cliIndexes[FORK_INDEX]?.concurrently).toBe(true);
    expect(cliIndexes[FORK_INDEX]?.where).toBe(FORK_PREDICATE);
    expect(cliIndexes[CLI_ORG_INDEX]?.concurrently).toBe(true);
    expect(cliIndexes[CLI_ORG_INDEX]?.where).toBe(CLI_ORG_PREDICATE);
    expect(v2Indexes[V2_ORG_INDEX]?.concurrently).toBe(true);
    expect(v2Indexes[V2_ORG_INDEX]?.where).toBe(V2_ORG_PREDICATE);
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${FORK_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${FORK_INDEX}" ON "cli_sessions" USING btree ("kilo_user_id") WHERE ${FORK_PREDICATE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${CLI_ORG_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${CLI_ORG_INDEX}" ON "cli_sessions" USING btree ("organization_id") WHERE ${CLI_ORG_PREDICATE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${V2_ORG_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${V2_ORG_INDEX}" ON "cli_sessions_v2" USING btree ("organization_id") WHERE ${V2_ORG_PREDICATE};`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('probes only predicate-matching rows for fork counts and organization adoption', () => {
    const unrelatedRows: SessionRow[] = Array.from({ length: 50_000 }, (_, index) => ({
      kilo_user_id: `other-${index}`,
      organization_id: 'org-1',
      cloud_agent_session_id: null,
      is_fork: false,
    }));
    const rows: SessionRow[] = [
      ...unrelatedRows,
      {
        kilo_user_id: 'user-1',
        organization_id: null,
        cloud_agent_session_id: null,
        is_fork: false,
      },
      {
        kilo_user_id: 'user-1',
        organization_id: null,
        cloud_agent_session_id: null,
        is_fork: true,
      },
      {
        kilo_user_id: 'user-1',
        organization_id: null,
        cloud_agent_session_id: null,
        is_fork: true,
      },
      {
        kilo_user_id: 'user-2',
        organization_id: 'org-1',
        cloud_agent_session_id: 'agent-1',
        is_fork: false,
      },
      {
        kilo_user_id: 'user-3',
        organization_id: 'org-1',
        cloud_agent_session_id: null,
        is_fork: false,
      },
    ];

    const cliIndexes = indexDefinitions(schema.cliSessions);
    const v2Indexes = indexDefinitions(schema.cli_sessions_v2);
    const indexed = sessionWork(cliIndexes, v2Indexes, rows, 'user-1', 'org-1');
    const unindexed = sessionWork(new Map(), new Map(), rows, 'user-1', 'org-1');

    expect(indexed).toEqual({ forkCount: 2, cliOrgProbe: 1, v2OrgProbe: 1 });
    expect(unindexed).toEqual({
      forkCount: rows.length,
      cliOrgProbe: rows.length,
      v2OrgProbe: rows.length,
    });
    expect(indexed.forkCount).toBeLessThan(unindexed.forkCount / 1000);
    expect(indexed.cliOrgProbe).toBeLessThan(unindexed.cliOrgProbe / 1000);
    expect(indexed.v2OrgProbe).toBeLessThan(unindexed.v2OrgProbe / 1000);
  });
});
