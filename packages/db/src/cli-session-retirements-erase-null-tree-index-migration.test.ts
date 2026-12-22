/**
 * Guards the concurrent partial B-tree index on `cli_session_retirements`:
 * `cli_session_retirements_erase_null_tree` on `(kilo_user_id, erase_root_session_id)`
 * `WHERE erase_after IS NULL`. Erase-commit transactions filter retired sessions
 * with `erase_after IS NULL`; the existing partial indexes only cover
 * `erase_after IS NOT NULL`. Like `migration-journal.test.ts` this reads
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0534_cli_session_retirements_erase_null_tree_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'cli_session_retirements_erase_null_tree';
const PENDING_TREE_INDEX = 'cli_session_retirements_pending_tree';
const PENDING_DUE_INDEX = 'cli_session_retirements_pending_due';
const PENDING_USER_DUE_INDEX = 'cli_session_retirements_pending_user_due';

type WhereQuery = { sql: string; params: unknown[] };
type DeclaredIndex = {
  columns: string[];
  unique: boolean;
  concurrently: boolean | undefined;
  method: string | undefined;
  where: WhereQuery | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries: [string, DeclaredIndex][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) continue;
    const where = index.config.where;
    const method = (index.config as { method?: string }).method;
    entries.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const name = (column as { name?: unknown }).name;
          return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently ?? false,
        method,
        where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readSnapshot(idx: number): {
  id: string;
  prevId: string;
  tables: Record<string, { indexes: Record<string, unknown> }>;
} {
  return JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        'migrations',
        'meta',
        `${idx.toString().padStart(4, '0')}_snapshot.json`
      ),
      'utf-8'
    )
  );
}

type RetirementRow = {
  kilo_user_id: string;
  session_id: string;
  erase_root_session_id: string;
  erase_after: string | null;
};

/**
 * Deterministic structural work model for an erase-commit lookup. The primary
 * key is `(kilo_user_id, session_id)`, but the lookup constrains
 * `erase_root_session_id` and `erase_after IS NULL`, not `session_id`. Without
 * a matching partial index PostgreSQL scans every retirement row for the user
 * via the primary key and filters heap rows. Both existing partial indexes
 * cover only `erase_after IS NOT NULL`, so they cannot serve this predicate.
 */
function eraseNullLookupWork(
  indexes: Map<string, DeclaredIndex>,
  rows: RetirementRow[],
  kiloUserId: string,
  eraseRootSessionId: string
): number {
  const userRows = rows.filter(row => row.kilo_user_id === kiloUserId);
  const matches = userRows.filter(
    row => row.erase_root_session_id === eraseRootSessionId && row.erase_after === null
  ).length;
  const index = indexes.get(INDEX_NAME);
  if (
    index &&
    index.concurrently === true &&
    index.unique === false &&
    index.method === 'btree' &&
    index.columns.length === 2 &&
    index.columns[0] === 'kilo_user_id' &&
    index.columns[1] === 'erase_root_session_id' &&
    index.where !== null &&
    index.where.sql === `"cli_session_retirements"."erase_after" IS NULL`
  ) {
    return matches + 1;
  }
  return userRows.length + matches;
}

describe('cli_session_retirements erase_null_tree index migration', () => {
  it('declares the concurrent partial btree index', () => {
    const indexes = indexDefinitions(schema.cli_session_retirements);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['kilo_user_id', 'erase_root_session_id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: `"cli_session_retirements"."erase_after" IS NULL`,
        params: [],
      },
    });
  });

  it('keeps every existing column and index unchanged', () => {
    const indexes = indexDefinitions(schema.cli_session_retirements);
    expect(indexes.get(PENDING_TREE_INDEX)).toEqual({
      columns: ['kilo_user_id', 'erase_root_session_id', 'session_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: {
        sql: `"cli_session_retirements"."erase_after" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get(PENDING_DUE_INDEX)).toEqual({
      columns: ['erase_after', 'kilo_user_id', 'session_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: {
        sql: `"cli_session_retirements"."erase_after" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get(PENDING_USER_DUE_INDEX)).toEqual({
      columns: ['kilo_user_id', 'erase_after', 'session_id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: `"cli_session_retirements"."erase_after" IS NOT NULL`,
        params: [],
      },
    });
    expect([...indexes.keys()]).toEqual([
      PENDING_TREE_INDEX,
      PENDING_DUE_INDEX,
      INDEX_NAME,
      PENDING_USER_DUE_INDEX,
    ]);

    const tableConfig = getTableConfig(schema.cli_session_retirements);
    const columns = tableConfig.columns.map(column => column.name);
    expect(columns).toEqual([
      'kilo_user_id',
      'session_id',
      'retired_at',
      'erase_root_session_id',
      'erase_after',
    ]);
    const primaryKey = tableConfig.primaryKeys[0];
    expect(primaryKey?.columns.map(column => column.name)).toEqual(['kilo_user_id', 'session_id']);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(534);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0533_microdollar_usage_metadata_auto_model_created_at_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.cli_session_retirements']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'erase_root_session_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: '"cli_session_retirements"."erase_after" IS NULL',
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_session_retirements" USING btree ("kilo_user_id","erase_root_session_id") WHERE "cli_session_retirements"."erase_after" IS NULL;`,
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

  it('keeps erase_after IS NULL lookups selective against user lifetime retirements', () => {
    const rows: RetirementRow[] = [];
    for (let index = 0; index < 5000; index++) {
      rows.push({
        kilo_user_id: 'user-1',
        session_id: `retired-${index}`,
        erase_root_session_id: `root-${index}`,
        // Completed retirements: the existing partial indexes cover these.
        erase_after: '2025-01-01T00:00:00Z',
      });
    }
    const targetRoot = 'root-42';
    rows.push({
      kilo_user_id: 'user-1',
      session_id: 'pending-1',
      erase_root_session_id: targetRoot,
      erase_after: null,
    });
    rows.push({
      kilo_user_id: 'user-1',
      session_id: 'pending-other',
      erase_root_session_id: 'root-other',
      erase_after: null,
    });
    rows.push({
      kilo_user_id: 'user-2',
      session_id: 'pending-1',
      erase_root_session_id: targetRoot,
      erase_after: null,
    });

    const indexes = indexDefinitions(schema.cli_session_retirements);
    const withIndex = eraseNullLookupWork(indexes, rows, 'user-1', targetRoot);
    const legacyOnly = eraseNullLookupWork(new Map(), rows, 'user-1', targetRoot);

    expect(withIndex).toBe(2);
    expect(legacyOnly).toBeGreaterThan(5000);
    expect(withIndex).toBeLessThan(legacyOnly / 1000);
  });
});
