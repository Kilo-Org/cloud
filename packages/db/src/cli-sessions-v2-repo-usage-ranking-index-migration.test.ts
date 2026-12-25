/**
 * Guards the concurrent partial index for organization repository-usage
 * ranking on cli_sessions_v2:
 * `IDX_cli_sessions_v2_repo_usage_ranking` on
 * `cli_sessions_v2 (kilo_user_id, organization_id, git_url, created_at)`.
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

const MIGRATION_TAG = '0568_cli_sessions_v2_repo_usage_ranking_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cli_sessions_v2_repo_usage_ranking';
const WHERE_SQL = `"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL AND "cli_sessions_v2"."git_url" IS NOT NULL`;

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

type RankingRow = {
  kilo_user_id: string;
  organization_id: string | null;
  git_url: string | null;
  parent_session_id: string | null;
  cloud_agent_session_id: string | null;
  created_at: string;
};

type UsageRecord = { count: number; latestUsedAt: string };

/**
 * Deterministic structural work model for the repository-usage ranking
 * aggregation: filter one owner and tenant to top-level Cloud Agent sessions
 * with a repository URL, then group by repository URL and aggregate count and
 * latest created_at. With this partial composite index the planner scans only
 * the matching owner/tenant entries; without it every cli_sessions_v2 row is
 * scanned and filtered.
 */
function repositoryUsageWork(
  indexes: Map<string, DeclaredIndex>,
  rows: RankingRow[],
  userId: string,
  organizationId: string
): { scanWork: number; usage: Map<string, UsageRecord> } {
  const supportingIndex = indexes.get(INDEX_NAME);
  const indexed =
    supportingIndex !== undefined &&
    supportingIndex.concurrently === true &&
    supportingIndex.columns.map(column => column.name).join(',') ===
      'kilo_user_id,organization_id,git_url,created_at' &&
    supportingIndex.where?.sql === WHERE_SQL;

  const matches = (row: RankingRow) =>
    row.kilo_user_id === userId &&
    row.organization_id === organizationId &&
    row.parent_session_id === null &&
    row.cloud_agent_session_id !== null &&
    row.git_url !== null;

  const candidates = indexed ? rows.filter(matches) : rows;
  const usage = new Map<string, UsageRecord>();
  for (const row of candidates) {
    if (!matches(row) || row.git_url === null) continue;
    const key = row.git_url.toLowerCase();
    const existing = usage.get(key);
    if (existing) {
      existing.count += 1;
      if (row.created_at > existing.latestUsedAt) existing.latestUsedAt = row.created_at;
    } else {
      usage.set(key, { count: 1, latestUsedAt: row.created_at });
    }
  }
  return { scanWork: candidates.length, usage };
}

describe('cli_sessions_v2 repository usage ranking index', () => {
  it('declares the concurrent partial ranking index on owner, tenant, and repository', () => {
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
      where: { sql: WHERE_SQL, params: [] },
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
      'cli_sessions_v2_git_url_branch_idx',
      'IDX_cli_sessions_v2_git_url_pr_number',
      'IDX_cli_sessions_v2_live_roster_active',
      'IDX_cli_sessions_v2_standalone_organization',
      'IDX_cli_sessions_v2_standalone_user',
      'IDX_cli_sessions_v2_user_cloud_agent_created',
      INDEX_NAME,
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
    expect(entry.idx).toBe(568);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0567_demote_invalid_personal_github_workflow_roles');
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
      where: WHERE_SQL,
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_sessions_v2" USING btree ("kilo_user_id","organization_id","git_url","created_at") WHERE ${WHERE_SQL};`,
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

  it('matches the production repository-usage query that uses this index', () => {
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
    expect(source).toContain('.groupBy(cli_sessions_v2.git_url)');
    expect(source).toContain('max(cli_sessions_v2.created_at)');
  });

  it('reduces structural ranking work by avoiding full-table scans', () => {
    const rows: RankingRow[] = [];
    for (let index = 0; index < 2000; index++) {
      const matching = index < 6;
      rows.push({
        kilo_user_id: matching ? 'user-a' : `user-${(index % 50) + 1}`,
        organization_id: matching ? 'org-a' : `org-${(index % 40) + 1}`,
        git_url: `https://github.com/acme/repo-${index % 2}`,
        parent_session_id: matching || index % 2 === 0 ? null : 'parent',
        cloud_agent_session_id: 'agent',
        created_at: `2026-01-0${(index % 9) + 1}T00:00:00Z`,
      });
    }
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    const indexed = repositoryUsageWork(indexes, rows, 'user-a', 'org-a');
    const unindexed = repositoryUsageWork(new Map(), rows, 'user-a', 'org-a');

    expect(indexes.get(INDEX_NAME)?.concurrently).toBe(true);
    expect(indexed.scanWork).toBe(6);
    expect(unindexed.scanWork).toBe(rows.length);
    expect(indexed.scanWork).toBeLessThan(unindexed.scanWork / 100);
    expect(indexed.usage).toEqual(unindexed.usage);
    expect(indexed.usage.get('https://github.com/acme/repo-0')).toEqual({
      count: 3,
      latestUsedAt: '2026-01-05T00:00:00Z',
    });
    expect(indexed.usage.get('https://github.com/acme/repo-1')).toEqual({
      count: 3,
      latestUsedAt: '2026-01-06T00:00:00Z',
    });
  });
});
