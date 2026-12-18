/**
 * Guards the concurrent partial index for live cloud-agent candidate lookups on
 * cli_sessions_v2: `IDX_cli_sessions_v2_user_cloud_agent_created` on
 * `(kilo_user_id, created_at DESC NULLS FIRST)` where top-level cloud-agent
 * sessions only. Like `migration-journal.test.ts` this reads generated files
 * and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0509_cli_sessions_v2_user_cloud_agent_created_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cli_sessions_v2_user_cloud_agent_created';
const WHERE_SQL =
  '"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: string | null;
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
        where: where ? dialect.sqlToQuery(where).sql : null,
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
  parent_session_id: string | null;
  cloud_agent_session_id: string | null;
  created_at: number;
};

/**
 * Deterministic structural work model for the live cloud-agent candidate
 * query: `kilo_user_id = $1`, top-level, cloud-agent rows only, ordered by
 * `created_at DESC` and capped at `limit`. A matching partial index visits
 * only the matching rows; otherwise PostgreSQL walks the user's created_at
 * index and heap-fetches CLI sessions and subagent sessions to discard them.
 */
function candidateWork(
  indexes: Map<string, DeclaredIndex>,
  rows: SessionRow[],
  userId: string,
  limit: number
): number {
  const partialIndex = [...indexes.values()].find(
    index =>
      index.concurrently === true &&
      index.columns[0]?.name === 'kilo_user_id' &&
      index.columns[1]?.name === 'created_at' &&
      index.columns[1]?.order === 'desc' &&
      index.columns[1]?.nulls === 'first' &&
      index.where?.includes('"parent_session_id" IS NULL') === true &&
      index.where?.includes('"cloud_agent_session_id" IS NOT NULL') === true
  );
  const matches = rows
    .filter(
      row =>
        row.kilo_user_id === userId &&
        row.parent_session_id === null &&
        row.cloud_agent_session_id !== null
    )
    .sort((a, b) => b.created_at - a.created_at);
  if (partialIndex) return Math.min(matches.length, limit);
  const userRows = rows.filter(row => row.kilo_user_id === userId);
  return userRows.length;
}

describe('cli_sessions_v2 user cloud-agent created index', () => {
  it('declares the concurrent partial kilo_user_id and created_at DESC index', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: WHERE_SQL,
    });
  });

  it('keeps every existing index unchanged', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    expect([...indexes.keys()]).toEqual([
      'IDX_cli_sessions_v2_parent_session_id_kilo_user_id',
      'IDX_cli_sessions_v2_profile_id',
      'UQ_cli_sessions_v2_public_id',
      'UQ_cli_sessions_v2_cloud_agent_session_id',
      'IDX_cli_sessions_v2_organization_id',
      'IDX_cli_sessions_v2_user_updated',
      'IDX_cli_sessions_v2_user_activity',
      'IDX_cli_sessions_v2_briefing_activity',
      'IDX_cli_sessions_v2_user_created',
      INDEX_NAME,
      'IDX_cli_sessions_v2_user_worktree_updated',
      'IDX_cli_sessions_v2_workspace_activity',
      'IDX_cli_sessions_v2_workspace_active',
      'cli_sessions_v2_git_url_branch_idx',
      'IDX_cli_sessions_v2_git_url_pr_number',
    ]);

    expect(indexes.get('IDX_cli_sessions_v2_user_created')).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get('UQ_cli_sessions_v2_cloud_agent_session_id')).toEqual({
      columns: [{ name: 'cloud_agent_session_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: undefined,
      where: '"cli_sessions_v2"."cloud_agent_session_id" is not null',
    });
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(509);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0508_usage_hourly_repairs');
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
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_sessions_v2" USING btree ("kilo_user_id","created_at" DESC NULLS FIRST) WHERE ${WHERE_SQL};`,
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

  it('matches the production live cloud-agent candidate query that uses this index', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const source = fs.readFileSync(
      path.join(root, 'apps/web/src/lib/active-sessions-list.ts'),
      'utf-8'
    );
    expect(source).toContain('.from(cli_sessions_v2)');
    expect(source).toContain('eq(cli_sessions_v2.kilo_user_id, userId)');
    expect(source).toContain('isNull(cli_sessions_v2.parent_session_id)');
    expect(source).toContain('isNotNull(cli_sessions_v2.cloud_agent_session_id)');
    expect(source).toContain('.orderBy(desc(cli_sessions_v2.created_at))');
  });

  it('reduces structural scan work for top-level cloud-agent candidate queries', () => {
    const rows: SessionRow[] = [];
    for (let index = 0; index < 100; index++) {
      rows.push({
        kilo_user_id: 'user-1',
        parent_session_id: null,
        cloud_agent_session_id: null,
        created_at: index,
      });
      rows.push({
        kilo_user_id: 'user-1',
        parent_session_id: `parent-${index}`,
        cloud_agent_session_id: `subagent-${index}`,
        created_at: index + 1000,
      });
    }
    for (let index = 0; index < 10; index++) {
      rows.push({
        kilo_user_id: 'user-1',
        parent_session_id: null,
        cloud_agent_session_id: `cloud-${index}`,
        created_at: index + 2000,
      });
    }
    for (let index = 0; index < 500; index++) {
      rows.push({
        kilo_user_id: 'user-2',
        parent_session_id: null,
        cloud_agent_session_id: `other-cloud-${index}`,
        created_at: index,
      });
    }

    const indexes = indexDefinitions(schema.cli_sessions_v2);
    const indexed = candidateWork(indexes, rows, 'user-1', 10);
    const unindexed = candidateWork(new Map(), rows, 'user-1', 10);

    expect(indexes.get(INDEX_NAME)?.concurrently).toBe(true);
    expect(indexed).toBe(10);
    expect(unindexed).toBe(210);
    expect(indexed).toBeLessThan(unindexed / 10);
  });
});
