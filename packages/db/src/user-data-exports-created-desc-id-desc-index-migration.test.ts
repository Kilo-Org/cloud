/**
 * Guards the concurrent ordering index for the admin user data-exports list:
 * `IDX_user_data_exports_created_desc_id_desc` on
 * `user_data_exports ("created_at" DESC NULLS FIRST, "id" DESC NULLS FIRST)`.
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

const MIGRATION_TAG = '0587_user_data_exports_created_desc_id_desc_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const TABLE_NAME = 'user_data_exports';
const INDEX_NAME = 'IDX_user_data_exports_created_desc_id_desc';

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

type ExportListRow = { created_at: string; id: string };

/**
 * Deterministic structural work model for the admin export list's
 * `ORDER BY created_at DESC, id DESC LIMIT n`. With the matching descending
 * index, PostgreSQL walks only the requested page in index order; without it,
 * every matching row must be read and sorted before the limit applies.
 */
function listOrderingWork(
  indexes: Map<string, DeclaredIndex>,
  rows: ExportListRow[],
  limit: number
): { scanned: number; sorted: number; orderedByCreatedAtDescIdDesc: boolean } {
  const index = indexes.get(INDEX_NAME);
  const orderedByCreatedAtDescIdDesc =
    index?.concurrently === true &&
    index.where === null &&
    index.columns.every(
      (column, position) =>
        column.name === (position === 0 ? 'created_at' : 'id') &&
        column.order === 'desc' &&
        column.nulls === 'first'
    ) &&
    index.columns.length === 2;
  return {
    scanned: orderedByCreatedAtDescIdDesc ? Math.min(limit, rows.length) : rows.length,
    sorted: orderedByCreatedAtDescIdDesc ? 0 : rows.length,
    orderedByCreatedAtDescIdDesc,
  };
}

describe('user_data_exports created_at desc id desc index', () => {
  it('declares the concurrent descending index on (created_at, id)', () => {
    const indexes = indexDefinitions(schema.user_data_exports);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'created_at', order: 'desc', nulls: 'first' },
        { name: 'id', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps existing user_data_exports indexes unchanged', () => {
    const indexes = indexDefinitions(schema.user_data_exports);
    expect([...indexes.keys()]).toEqual([
      'UQ_user_data_exports_single_active',
      'UQ_user_data_exports_single_active_org',
      'IDX_user_data_exports_user_created',
      'IDX_user_data_exports_org_created',
      'IDX_user_data_exports_lease_expiry',
      'IDX_user_data_exports_ready_expiry',
      'IDX_user_data_exports_failed_multipart',
      'IDX_user_data_exports_email_lease_expiry',
      INDEX_NAME,
      'IDX_user_data_exports_ready_pending_email',
      'IDX_user_data_exports_ready_sending_email',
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
    expect(entry.idx).toBe(587);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0586_user_deletion_step_keys');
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
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
        { expression: 'id', isExpression: false, asc: false, nulls: 'first' },
      ],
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);`,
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

  it('pages the export list without sorting every matching row when indexed', () => {
    const rows: ExportListRow[] = Array.from({ length: 20_000 }, (_, index) => ({
      created_at: `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    }));
    const indexes = indexDefinitions(schema.user_data_exports);
    const indexed = listOrderingWork(indexes, rows, 25);
    const unindexed = listOrderingWork(new Map(), rows, 25);

    expect(indexed).toEqual({ scanned: 25, sorted: 0, orderedByCreatedAtDescIdDesc: true });
    expect(unindexed).toEqual({
      scanned: rows.length,
      sorted: rows.length,
      orderedByCreatedAtDescIdDesc: false,
    });
    expect(indexed.scanned).toBeLessThan(unindexed.scanned / 100);
  });
});
