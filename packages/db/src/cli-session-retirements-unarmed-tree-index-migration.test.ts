/**
 * Guards the concurrent partial index for unarmed erase-tree lookups on
 * `cli_session_retirements`:
 * `cli_session_retirements_unarmed_tree` on
 * `cli_session_retirements (kilo_user_id, erase_root_session_id)`
 * `WHERE erase_after IS NULL`.
 * Like `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0497_cli_session_retirements_unarmed_tree_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'cli_session_retirements_unarmed_tree';
const PENDING_TREE_INDEX = 'cli_session_retirements_pending_tree';
const PENDING_DUE_INDEX = 'cli_session_retirements_pending_due';

type IndexColumn = { name: string };
type ColumnIndexConfig = { order?: string; nulls?: string };
type IndexDefinition = {
  columns: IndexColumn[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: string | null;
};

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

type RetirementRow = {
  session_id: string;
  kilo_user_id: string;
  erase_root_session_id: string;
  erase_after: string | null;
};

type UnarmedLookup = {
  kilo_user_id: string;
  erase_root_session_id?: string;
};

/**
 * Counts the rows a planner examines for an `erase_after IS NULL` lookup.
 * The primary key leads with `kilo_user_id` but does not include
 * `erase_root_session_id`, so it filters every retired row for the user on the
 * heap. A partial `erase_after IS NOT NULL` index cannot answer the query. Only
 * an index leading with `kilo_user_id` whose predicate admits `erase_after IS
 * NULL` can avoid scanning all lifetime retirements for the user.
 */
function planUnarmedLookup(
  index: IndexDefinition,
  rows: RetirementRow[],
  lookup: UnarmedLookup
) {
  const admitsUnarmed = index.where === null || index.where.includes('"erase_after" IS NULL');
  if (index.columns[0]?.name !== 'kilo_user_id' || !admitsUnarmed) {
    return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
  }
  const unarmedRows = rows.filter(
    row => row.kilo_user_id === lookup.kilo_user_id && row.erase_after === null
  );
  const canFilterTree =
    lookup.erase_root_session_id !== undefined &&
    index.columns[1]?.name === 'erase_root_session_id';
  const matches = canFilterTree
    ? unarmedRows.filter(row => row.erase_root_session_id === lookup.erase_root_session_id)
    : unarmedRows;
  return {
    indexProbes: matches.length,
    heapFetches: matches.length,
    total: matches.length,
  };
}

describe('cli_session_retirements unarmed tree index', () => {
  it('declares the concurrent partial index on (kilo_user_id, erase_root_session_id) WHERE erase_after IS NULL', () => {
    const indexes = indexDefinitions(schema.cli_session_retirements);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'erase_root_session_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: '"cli_session_retirements"."erase_after" IS NULL',
    });
  });

  it('keeps the existing pending indexes and primary key unchanged', () => {
    const indexes = indexDefinitions(schema.cli_session_retirements);
    expect([...indexes.keys()]).toEqual([PENDING_TREE_INDEX, PENDING_DUE_INDEX, INDEX_NAME]);
    expect(indexes.get(PENDING_TREE_INDEX)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'erase_root_session_id', order: 'asc', nulls: 'last' },
        { name: 'session_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      where: '"cli_session_retirements"."erase_after" IS NOT NULL',
    });
    expect(indexes.get(PENDING_DUE_INDEX)).toEqual({
      columns: [
        { name: 'erase_after', order: 'asc', nulls: 'last' },
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'session_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      where: '"cli_session_retirements"."erase_after" IS NOT NULL',
    });

    const tableConfig = getTableConfig(schema.cli_session_retirements);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'kilo_user_id',
      'session_id',
      'retired_at',
      'erase_root_session_id',
      'erase_after',
    ]);
    expect(tableConfig.primaryKeys[0]?.columns.map(column => column.name)).toEqual([
      'kilo_user_id',
      'session_id',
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
    expect(entry.idx).toBe(497);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0496_kilocode_users_user_numeric_id_covering_index');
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
    expect(
      currentSnapshot.tables['public.cli_session_retirements']?.indexes[INDEX_NAME]
    ).toEqual({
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

  it('serves unarmed erase-tree and user lookups via the partial index instead of scanning all user retirements', () => {
    const rows: RetirementRow[] = [];
    for (let user = 0; user < 8; user++) {
      for (let tree = 0; tree < 4; tree++) {
        for (let session = 0; session < 50; session++) {
          rows.push({
            session_id: `session-${user}-${tree}-${session}`,
            kilo_user_id: `user-${user}`,
            erase_root_session_id: `root-${user}-${tree}`,
            erase_after: session < 5 ? null : `2026-01-01T00:00:${session}+00:00`,
          });
        }
      }
    }

    const indexes = indexDefinitions(schema.cli_session_retirements);
    const unarmedTree = indexes.get(INDEX_NAME);
    const pendingTree = indexes.get(PENDING_TREE_INDEX);
    if (!unarmedTree || !pendingTree) {
      throw new Error('missing cli_session_retirements index');
    }

    const userRetirements = rows.filter(row => row.kilo_user_id === 'user-3');
    expect(userRetirements).toHaveLength(200);

    const treeLookup = { kilo_user_id: 'user-3', erase_root_session_id: 'root-3-2' };
    expect(planUnarmedLookup(unarmedTree, rows, treeLookup)).toEqual({
      indexProbes: 5,
      heapFetches: 5,
      total: 5,
    });
    expect(planUnarmedLookup(pendingTree, rows, treeLookup)).toEqual({
      indexProbes: 0,
      heapFetches: rows.length,
      total: rows.length,
    });

    const userLookup = { kilo_user_id: 'user-3' };
    expect(planUnarmedLookup(unarmedTree, rows, userLookup)).toEqual({
      indexProbes: 20,
      heapFetches: 20,
      total: 20,
    });
    expect(planUnarmedLookup(pendingTree, rows, userLookup)).toEqual({
      indexProbes: 0,
      heapFetches: rows.length,
      total: rows.length,
    });

    const bestTreeWork = Math.min(
      ...[...indexes.values()].map(index => planUnarmedLookup(index, rows, treeLookup).total)
    );
    const bestUserWork = Math.min(
      ...[...indexes.values()].map(index => planUnarmedLookup(index, rows, userLookup).total)
    );
    expect(bestTreeWork).toBe(5);
    expect(bestUserWork).toBe(20);
    expect(bestTreeWork).toBeLessThan(userRetirements.length);
    expect(bestUserWork).toBeLessThan(userRetirements.length);
  });
});
