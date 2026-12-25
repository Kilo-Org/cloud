/**
 * Guards the concurrent partial index for organization repository usage
 * aggregation on cli_sessions_v2:
 * `IDX_cli_sessions_v2_user_org_repo_usage` on
 * `cli_sessions_v2 (kilo_user_id, organization_id, git_url, created_at)`
 * `WHERE parent_session_id IS NULL AND cloud_agent_session_id IS NOT NULL
 * AND git_url IS NOT NULL`.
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

const MIGRATION_TAG = '0566_cli_sessions_v2_repo_usage_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cli_sessions_v2_user_org_repo_usage';
const PARTIAL_WHERE_SQL =
  '"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL AND "cli_sessions_v2"."git_url" IS NOT NULL';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries: [string, DeclaredIndex][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) throw new Error('index is missing a name');
    const where = index.config.where;
    entries.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const columnName = (column as { name?: unknown }).name;
          const indexConfig = (column as { indexConfig?: { order?: string; nulls?: string } })
            .indexConfig;
          return {
            name:
              typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql,
            order: indexConfig?.order ?? 'asc',
            nulls: indexConfig?.nulls ?? 'last',
          };
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: where ? dialect.sqlToQuery(where) : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type SessionRow = {
  kilo_user_id: string;
  organization_id: string | null;
  git_url: string | null;
  parent_session_id: string | null;
  cloud_agent_session_id: string | null;
  created_at: string;
};

/**
 * Deterministic structural work model for the repository usage aggregation in
 * `loadRepositoryUsageByKey`: filter one user's organization by top-level
 * Cloud Agent sessions with a repository URL, then group by `git_url` and
 * aggregate `count`/`max(created_at)`. With this partial composite index the
 * planner reads only the matching tenant rows; without it every session row
 * is scanned and filtered.
 */
function repoUsageWork(
  indexes: Map<string, DeclaredIndex>,
  rows: SessionRow[],
  kiloUserId: string,
  organizationId: string
): { scannedRows: number; matchingRows: number } {
  const supportingIndex = [...indexes.values()].find(
    index =>
      index.concurrently === true &&
      index.where?.sql === PARTIAL_WHERE_SQL &&
      index.columns.length === 4 &&
      index.columns[0]?.name === 'kilo_user_id' &&
      index.columns[1]?.name === 'organization_id' &&
      index.columns[2]?.name === 'git_url' &&
      index.columns[3]?.name === 'created_at'
  );
  const matches = (row: SessionRow) =>
    row.kilo_user_id === kiloUserId &&
    row.organization_id === organizationId &&
    row.parent_session_id === null &&
    row.cloud_agent_session_id !== null &&
    row.git_url !== null;
  const matchingRows = rows.filter(matches).length;
  return {
    scannedRows: supportingIndex ? matchingRows : rows.length,
    matchingRows,
  };
}

describe('cli_sessions_v2 repo usage index', () => {
  it('declares the concurrent partial composite index on repository usage columns', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'git_url', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: PARTIAL_WHERE_SQL,
        params: [],
      },
    });
  });

  it('keeps existing cli_sessions_v2 indexes, primary key, and foreign keys unchanged', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    expect([...indexes.keys()]).toEqual([
      'IDX_cli_sessions_v2_parent_session_id_kilo_user_id',
      'IDX_cli_sessions_v2_profile_id',
      'IDX_cli_sessions_v2_profile_activity',
      'UQ_cli_sessions_v2_public_id',
      'UQ_cli_sessions_v2_cloud_agent_session_id',
      'IDX_cli_sessions_v2_organization_id',
      'IDX_cli_sessions_v2_user_updated',
      'IDX_cli_sessions_v2_user_session',
      'IDX_cli_sessions_v2_user_activity',
      'IDX_cli_sessions_v2_briefing_activity',
      'IDX_cli_sessions_v2_user_created',
      'IDX_cli_sessions_v2_user_worktree_updated',
      'IDX_cli_sessions_v2_workspace_activity',
      'IDX_cli_sessions_v2_workspace_active',
      INDEX_NAME,
      'cli_sessions_v2_git_url_branch_idx',
      'IDX_cli_sessions_v2_git_url_pr_number',
      'IDX_cli_sessions_v2_live_roster_active',
      'IDX_cli_sessions_v2_standalone_organization',
      'IDX_cli_sessions_v2_standalone_user',
      'IDX_cli_sessions_v2_user_cloud_agent_created',
    ]);

    const tableConfig = getTableConfig(schema.cli_sessions_v2);
    expect(tableConfig.primaryKeys.map(key => key.columns.map(column => column.name))).toEqual([
      ['session_id', 'kilo_user_id'],
    ]);
    expect(tableConfig.foreignKeys.map(key => key.getName()).sort()).toEqual([
      'cli_sessions_v2_kilo_user_id_kilocode_users_id_fk',
      'cli_sessions_v2_organization_id_organizations_id_fk',
      'cli_sessions_v2_parent_session_id_kilo_user_id_fk',
      'cli_sessions_v2_profile_id_agent_environment_profiles_id_fk',
    ]);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(566);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0565_org_mcp_connect_events_connection_list_indexes');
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
    expect(currentSnapshot.tables['public.cli_sessions_v2']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'git_url', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: PARTIAL_WHERE_SQL,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_sessions_v2" USING btree ("kilo_user_id","organization_id","git_url","created_at") WHERE "cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL AND "cli_sessions_v2"."git_url" IS NOT NULL;`,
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

  it('matches the production repository usage query that uses this index', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const source = fs.readFileSync(
      path.join(root, 'apps/web/src/lib/cloud-agent/order-repositories.ts'),
      'utf-8'
    );
    expect(source).toContain('eq(cli_sessions_v2.kilo_user_id, userId)');
    expect(source).toContain('eq(cli_sessions_v2.organization_id, organizationId)');
    expect(source).toContain('isNull(cli_sessions_v2.parent_session_id)');
    expect(source).toContain('isNotNull(cli_sessions_v2.cloud_agent_session_id)');
    expect(source).toContain('isNotNull(cli_sessions_v2.git_url)');
    expect(source).toContain('max(cli_sessions_v2.created_at)');
    expect(source).toContain('.groupBy(cli_sessions_v2.git_url)');
  });

  it('reduces structural repository usage work to the matching tenant rows', () => {
    const rows: SessionRow[] = [];
    for (let index = 0; index < 5000; index++) {
      const isTarget = index < 5;
      rows.push({
        kilo_user_id: isTarget ? 'user-a' : `user-${index % 200}`,
        organization_id: isTarget ? 'org-a' : `org-${index % 40}`,
        git_url: `https://github.com/acme/repo-${index % 7}.git`,
        parent_session_id: index % 3 === 0 ? null : 'ses_parent',
        cloud_agent_session_id: index % 5 === 0 ? null : 'agent_child',
        created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      });
    }
    // Target rows must satisfy the partial predicate to match the production read.
    for (const row of rows.slice(0, 5)) {
      row.parent_session_id = null;
      row.cloud_agent_session_id = 'agent_child';
    }
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    const indexed = repoUsageWork(indexes, rows, 'user-a', 'org-a');
    const unindexed = repoUsageWork(new Map(), rows, 'user-a', 'org-a');

    expect(indexes.get(INDEX_NAME)?.concurrently).toBe(true);
    expect(indexed.matchingRows).toBe(5);
    expect(indexed.scannedRows).toBe(5);
    expect(unindexed.scannedRows).toBe(rows.length);
    expect(indexed.scannedRows).toBeLessThan(unindexed.scannedRows / 100);
  });
});
