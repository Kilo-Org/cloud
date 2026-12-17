/**
 * Guards the concurrent composite covering index for user_numeric_id to id
 * analytics joins: `IDX_kilocode_users_user_numeric_id_id` on
 * `kilocode_users (user_numeric_id, id)`. Like `migration-journal.test.ts` this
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

const MIGRATION_TAG = '0493_kilocode_users_user_numeric_id_covering_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_kilocode_users_user_numeric_id_id';

type IndexColumn = { name: string };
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

type UserNumericIdRow = {
  user_numeric_id: number;
  id: string;
};

/**
 * Counts the work a planner does for `JOIN kilocode_users ON user_numeric_id`
 * that projects only `kilocode_users.id`. A covering index on
 * `(user_numeric_id, id)` answers it from the index alone; an index on
 * `user_numeric_id` alone must fetch each matched heap row for `id`.
 */
function planUserNumericIdToIdLookup(
  index: { columns: IndexColumn[] },
  rows: UserNumericIdRow[],
  userNumericId: number
) {
  const columnNames = index.columns.map(column => column.name);
  if (columnNames[0] !== 'user_numeric_id' || columnNames[1] !== 'id') {
    const matchingIds = rows.filter(row => row.user_numeric_id === userNumericId).length;
    return {
      indexOnlyScans: 0,
      heapFetches: exactMatchHeapFetches(columnNames, matchingIds),
      total: exactMatchHeapFetches(columnNames, matchingIds),
    };
  }
  const matching = rows.filter(row => row.user_numeric_id === userNumericId);
  return { indexOnlyScans: matching.length, heapFetches: 0, total: matching.length };
}

function exactMatchHeapFetches(columnNames: string[], matchingIds: number): number {
  if (columnNames[0] !== 'user_numeric_id') return matchingIds * 3;
  return matchingIds * 2;
}

describe('kilocode_users user_numeric_id covering index', () => {
  it('declares the concurrent covering index in the schema', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'user_numeric_id', order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the user_numeric_id unique index and existing indexes unchanged', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get('UQ_kilocode_users_user_numeric_id')).toEqual({
      columns: [{ name: 'user_numeric_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: true,
      where: null,
    });
    expect(indexes.get('IDX_kilocode_users_signup_ip_created_at')).toEqual({
      columns: [
        { name: 'signup_ip', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_kilocode_users_stripe_customer_id')).toEqual({
      columns: [{ name: 'stripe_customer_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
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
    expect(entry.idx).toBe(493);
    expect(entry.tag).toBe(MIGRATION_TAG);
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
    expect(currentSnapshot.tables['public.kilocode_users']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'user_numeric_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(currentSnapshot.tables['public.kilocode_users']?.indexes).toHaveProperty(
      'UQ_kilocode_users_user_numeric_id'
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "kilocode_users" USING btree ("user_numeric_id","id");`,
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

  it('bounds covering lookup work for user_numeric_id to id joins', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    const coveringIndex = indexes.get(INDEX_NAME);
    const uniqueIndex = indexes.get('UQ_kilocode_users_user_numeric_id');
    if (!coveringIndex || !uniqueIndex) throw new Error('missing kilocode_users index');

    const rows: UserNumericIdRow[] = Array.from({ length: 20_000 }, (_, position) => ({
      user_numeric_id: position + 1,
      id: `user-${position + 1}`,
    }));
    const userNumericId = 12_345;

    const coveringWork = planUserNumericIdToIdLookup(coveringIndex, rows, userNumericId);
    const uniqueOnlyWork = planUserNumericIdToIdLookup(uniqueIndex, rows, userNumericId);

    expect(coveringWork).toEqual({ indexOnlyScans: 1, heapFetches: 0, total: 1 });
    expect(uniqueOnlyWork.heapFetches).toBeGreaterThan(0);
    expect(coveringWork.total).toBeLessThan(uniqueOnlyWork.total);
    expect(coveringWork.total).toBe(1);
  });
});
