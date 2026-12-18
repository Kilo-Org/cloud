/**
 * Guards the concurrent partial index for bulk-block history:
 * `IDX_kilocode_users_blocked_reason` on `kilocode_users (blocked_reason)`
 * filtered by `blocked_reason IS NOT NULL`, which backs
 * `admin.bulkBlock.recentBlocks` in `apps/web/src/routers/admin/bulk-block-router.ts`.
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

const MIGRATION_TAG = '0517_kilocode_users_blocked_reason_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_kilocode_users_blocked_reason';
const PREDICATE_EXPECTATION = '"kilocode_users"."blocked_reason" IS NOT NULL';
const EXISTING_BLOCK_INDEXES = [
  'IDX_kilocode_users_blocked_at',
  'IDX_kilocode_users_blocked_by_kilo_user_id',
];

type IndexColumn = { name: string; order?: string; nulls?: string };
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

type BlockedUserRow = {
  blocked_reason: string | null;
  blocked_at: string | null;
  updated_at: string;
};

/**
 * Counts rows the planner must read for the recent-blocks query. Without the
 * partial index every user row is scanned; with it only blocked users are read.
 */
function recentBlocksScanWork(
  index: { columns: IndexColumn[]; where: string | null } | undefined,
  rows: BlockedUserRow[]
): number {
  const matchesPredicate =
    index?.where === PREDICATE_EXPECTATION &&
    index.columns.length === 1 &&
    index.columns[0]?.name === 'blocked_reason';
  if (!matchesPredicate) return rows.length;
  return rows.filter(row => row.blocked_reason !== null).length + 1;
}

describe('kilocode_users blocked reason partial index', () => {
  it('declares the concurrent partial index on (blocked_reason) with the matching predicate', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'blocked_reason', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: PREDICATE_EXPECTATION,
    });
  });

  it('keeps existing block indexes, columns, and check constraints unchanged', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    for (const name of EXISTING_BLOCK_INDEXES) {
      expect(indexes.get(name)).toMatchObject({
        unique: false,
        where: null,
      });
    }

    const tableConfig = getTableConfig(schema.kilocode_users);
    const columnNames = tableConfig.columns.map(column => column.name);
    expect(columnNames).toContain('blocked_reason');
    expect(columnNames).toContain('blocked_at');
    expect(columnNames).toContain('blocked_by_kilo_user_id');
    const checkNames = tableConfig.checks.map(check => check.name);
    expect(checkNames).toContain('blocked_reason_not_empty');
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(517);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0516_environment_secret_pins_partial_indexes');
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
    expect(currentSnapshot.tables['public.kilocode_users']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [{ expression: 'blocked_reason', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where: PREDICATE_EXPECTATION,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    for (const name of EXISTING_BLOCK_INDEXES) {
      expect(currentSnapshot.tables['public.kilocode_users']?.indexes[name]).toBeDefined();
    }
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "kilocode_users" USING btree ("blocked_reason") WHERE ${PREDICATE_EXPECTATION};`,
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

  it('reduces blocked-reason scan work to blocked rows only', () => {
    const rows: BlockedUserRow[] = [];
    for (let user = 0; user < 1000; user++) {
      rows.push({
        blocked_reason: null,
        blocked_at: null,
        updated_at: '2026-01-01T00:00:00.000Z',
      });
    }
    for (let blocked = 0; blocked < 25; blocked++) {
      rows.push({
        blocked_reason: `reason-${blocked % 5}`,
        blocked_at: `2026-01-${String((blocked % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
        updated_at: '2026-01-01T00:00:00.000Z',
      });
    }

    const indexes = indexDefinitions(schema.kilocode_users);
    const indexed = recentBlocksScanWork(indexes.get(INDEX_NAME), rows);
    const sequential = recentBlocksScanWork(undefined, rows);

    expect(indexed).toBe(26);
    expect(sequential).toBe(1025);
    expect(indexed).toBeLessThan(sequential);
  });
});
