/**
 * Guards the concurrent partial index for verified PR stack-linking lookups:
 * `IDX_cli_sessions_v2_worktree_org_verified_pr_updated` on
 * `cli_sessions_v2 (cloud_agent_worktree_id, organization_id, updated_at DESC NULLS FIRST)`
 * filtered to worktree sessions with a verified PR link.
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

const MIGRATION_TAG = '0615_cli_sessions_v2_worktree_org_verified_pr_updated_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cli_sessions_v2_worktree_org_verified_pr_updated';
const INDEX_WHERE =
  '"cli_sessions_v2"."cloud_agent_worktree_id" IS NOT NULL AND "cli_sessions_v2"."pr_url" IS NOT NULL AND "cli_sessions_v2"."pr_number" IS NOT NULL AND "cli_sessions_v2"."pr_link_verified_at" IS NOT NULL';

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
  cloud_agent_worktree_id: string | null;
  organization_id: string | null;
  kilo_user_id: string;
  git_url: string;
  pr_url: string | null;
  pr_number: number | null;
  pr_link_verified_at: string | null;
  updated_at: string;
};

/**
 * Deterministic structural work model for `readVerifiedSessionsByWorktrees`:
 * scope to worktrees in the requested set, a matching git URL, a verified PR
 * link, and the tenant predicate, then rank per worktree by `updated_at DESC`.
 * The worktree-leading partial index reads only qualifying entries; without it
 * the planner scans the tenant's broader worktree history and heap-filters
 * PR-less and unverified sessions.
 */
function verifiedPrWork(
  indexes: Map<string, DeclaredIndex>,
  rows: readonly SessionRow[],
  query: {
    worktreeIds: readonly string[];
    gitUrl: string;
    owner: { organization_id: string | null; kilo_user_id: string };
  }
): { scannedRows: number; rankedWorktrees: Set<string> } {
  const index = indexes.get(INDEX_NAME);
  const covering =
    index?.concurrently === true &&
    index.where === INDEX_WHERE &&
    index.unique === false &&
    index.columns.map(column => column.name).join(',') ===
      'cloud_agent_worktree_id,organization_id,updated_at';
  const matching = rows.filter(
    row =>
      query.worktreeIds.includes(row.cloud_agent_worktree_id ?? '') &&
      row.git_url === query.gitUrl &&
      row.pr_url !== null &&
      row.pr_number !== null &&
      row.pr_link_verified_at !== null &&
      row.organization_id === query.owner.organization_id &&
      (query.owner.organization_id !== null || row.kilo_user_id === query.owner.kilo_user_id)
  );
  const scannedRows = covering ? matching.length : rows.length;
  return {
    scannedRows,
    rankedWorktrees: new Set(
      matching.map(row => row.cloud_agent_worktree_id).filter((id): id is string => id !== null)
    ),
  };
}

describe('cli_sessions_v2 verified PR worktree index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'cloud_agent_worktree_id', order: 'asc', nulls: 'last' },
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'updated_at', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: INDEX_WHERE,
    });
  });

  it('bounds verified-session lookups to matching worktrees and verified PR links', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    const rows: SessionRow[] = [];
    for (let i = 0; i < 600; i++) {
      rows.push({
        cloud_agent_worktree_id: i % 10 === 0 ? null : `worktree-${i % 30}`,
        organization_id: i % 2 === 0 ? 'org-1' : null,
        kilo_user_id: `user-${i % 20}`,
        git_url:
          i % 13 === 0
            ? 'https://github.com/example/other.git'
            : 'https://github.com/example/repo.git',
        pr_url: i % 3 === 0 ? null : `https://github.com/example/repo/pull/${i}`,
        pr_number: i % 5 === 0 ? null : i + 1,
        pr_link_verified_at:
          i % 7 === 0 ? null : `2026-12-25T00:00:${(i % 60).toString().padStart(2, '0')}Z`,
        updated_at: `2026-12-25T00:00:${(i % 60).toString().padStart(2, '0')}Z`,
      });
    }

    const orgWork = verifiedPrWork(indexes, rows, {
      worktreeIds: ['worktree-1', 'worktree-2'],
      gitUrl: 'https://github.com/example/repo.git',
      owner: { organization_id: 'org-1', kilo_user_id: 'user-0' },
    });
    expect(orgWork.rankedWorktrees.size).toBeGreaterThan(0);
    expect(orgWork.scannedRows).toBeLessThan(rows.length);
    expect(orgWork.scannedRows).toBeGreaterThan(0);

    const personalWork = verifiedPrWork(indexes, rows, {
      worktreeIds: ['worktree-1'],
      gitUrl: 'https://github.com/example/repo.git',
      owner: { organization_id: null, kilo_user_id: 'user-1' },
    });
    expect(personalWork.rankedWorktrees.size).toBeGreaterThan(0);
    expect(personalWork.scannedRows).toBeLessThan(rows.length);
    expect(personalWork.scannedRows).toBeGreaterThan(0);
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(615);
    expect(entry.when).toBeGreaterThan(1798467464954);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0614_byok_api_keys_user_provider_created_at_index');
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
    ) as { id: string; tables: Record<string, { indexes: Record<string, unknown> }> };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as {
      id: string;
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(previousSnapshot.tables['public.cli_sessions_v2']?.indexes[INDEX_NAME]).toBeUndefined();
    expect(currentSnapshot.id).toBe('00000000-0000-4000-8000-000000000615');
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.cli_sessions_v2']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'cloud_agent_worktree_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'updated_at', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      where: INDEX_WHERE,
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_sessions_v2" USING btree ("cloud_agent_worktree_id","organization_id","updated_at" DESC NULLS FIRST) WHERE "cli_sessions_v2"."cloud_agent_worktree_id" IS NOT NULL AND "cli_sessions_v2"."pr_url" IS NOT NULL AND "cli_sessions_v2"."pr_number" IS NOT NULL AND "cli_sessions_v2"."pr_link_verified_at" IS NOT NULL;`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS/);
  });
});
