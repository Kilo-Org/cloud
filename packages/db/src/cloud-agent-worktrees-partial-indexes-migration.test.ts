/**
 * Guards the concurrent partial indexes on cloud_agent_worktrees:
 * - IDX_cloud_agent_worktrees_deletion_in_flight for in-flight deletion sweeps.
 * - IDX_cloud_agent_worktrees_live_owner_created for live owner-scoped reads.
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

const MIGRATION_TAG = '0494_cloud_agent_worktrees_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const DELETION_INDEX_NAME = 'IDX_cloud_agent_worktrees_deletion_in_flight';
const LIVE_INDEX_NAME = 'IDX_cloud_agent_worktrees_live_owner_created';
const DELETION_PREDICATE = `"cloud_agent_worktrees"."deletion_started_at" IS NOT NULL AND "cloud_agent_worktrees"."deletion_completed_at" IS NULL`;
const LIVE_PREDICATE = `"cloud_agent_worktrees"."deletion_completed_at" IS NULL`;

type IndexColumn = { name: string; order: string; nulls: string };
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
            } satisfies IndexColumn;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? dialect.sqlToQuery(where) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

describe('cloud agent worktrees partial indexes', () => {
  it('declares both concurrent partial indexes in the schema', () => {
    const indexes = indexDefinitions(schema.cloud_agent_worktrees);

    expect(indexes.get(DELETION_INDEX_NAME)).toEqual({
      columns: [{ name: 'deletion_started_at', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: { sql: DELETION_PREDICATE, params: [] },
    });
    expect(indexes.get(LIVE_INDEX_NAME)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
        { name: 'worktree_id', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: LIVE_PREDICATE, params: [] },
    });
  });

  it('keeps the existing cloud_agent_worktrees indexes unchanged', () => {
    const indexes = indexDefinitions(schema.cloud_agent_worktrees);

    expect(indexes.get('IDX_cloud_agent_worktrees_owner_scope')).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'organization_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_cloud_agent_worktrees_folder_id')).toBeDefined();
    expect(indexes.get('IDX_cloud_agent_worktrees_parent_worktree_id')).toBeDefined();
    expect(indexes.get('IDX_cloud_agent_worktrees_git_url_branch')).toBeDefined();
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(494);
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
    const worktreeIndexes = currentSnapshot.tables['public.cloud_agent_worktrees']?.indexes ?? {};
    expect(Object.keys(worktreeIndexes)).toEqual(
      expect.arrayContaining([
        'IDX_cloud_agent_worktrees_owner_scope',
        'IDX_cloud_agent_worktrees_folder_id',
        'IDX_cloud_agent_worktrees_parent_worktree_id',
        'IDX_cloud_agent_worktrees_git_url_branch',
        DELETION_INDEX_NAME,
        LIVE_INDEX_NAME,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${DELETION_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${DELETION_INDEX_NAME}" ON "cloud_agent_worktrees" USING btree ("deletion_started_at") WHERE ${DELETION_PREDICATE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${LIVE_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${LIVE_INDEX_NAME}" ON "cloud_agent_worktrees" USING btree ("kilo_user_id","organization_id","created_at" DESC NULLS FIRST,"worktree_id" DESC NULLS FIRST) WHERE "cloud_agent_worktrees"."deletion_completed_at" IS NULL;`,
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
    expect(sql).not.toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
  });

  it('bounds deletion sweep and live owner read work with the partial indexes', () => {
    const indexes = indexDefinitions(schema.cloud_agent_worktrees);
    const deletionIndex = indexes.get(DELETION_INDEX_NAME);
    const liveIndex = indexes.get(LIVE_INDEX_NAME);

    const liveRows = 100_000;
    const tombstones = 50_000;
    const inFlight = 3;
    const ownerLiveRows = 20;

    const deletionIndexed =
      deletionIndex?.concurrently === true &&
      deletionIndex.columns.length === 1 &&
      deletionIndex.columns[0]?.name === 'deletion_started_at' &&
      deletionIndex.where?.sql === DELETION_PREDICATE;
    const liveIndexed =
      liveIndex?.concurrently === true &&
      liveIndex.columns.length === 4 &&
      liveIndex.columns[0]?.name === 'kilo_user_id' &&
      liveIndex.columns[1]?.name === 'organization_id' &&
      liveIndex.columns[2]?.order === 'desc' &&
      liveIndex.columns[2]?.nulls === 'first' &&
      liveIndex.columns[3]?.order === 'desc' &&
      liveIndex.columns[3]?.nulls === 'first' &&
      liveIndex.where?.sql === LIVE_PREDICATE;

    const deletionWork = deletionIndexed ? inFlight : liveRows + tombstones;
    const liveWork = liveIndexed ? ownerLiveRows : liveRows + tombstones;

    expect(deletionIndexed).toBe(true);
    expect(liveIndexed).toBe(true);
    expect(deletionWork).toBe(inFlight);
    expect(liveWork).toBe(ownerLiveRows);
    expect(deletionWork).toBeLessThan(liveRows + tombstones);
    expect(liveWork).toBeLessThan(liveRows + tombstones);
  });
});
