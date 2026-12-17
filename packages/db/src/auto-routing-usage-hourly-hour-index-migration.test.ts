/**
 * Guards the concurrent B-tree index on auto_routing_usage_hourly (hour). Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0494_auto_routing_usage_hourly_hour_btree_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_auto_routing_usage_hourly_hour_btree';
const EXISTING_BRIN_INDEX_NAME = 'IDX_auto_routing_usage_hourly_hour';
const EXISTING_USER_HOUR_INDEX_NAME = 'IDX_auto_routing_usage_hourly_user_hour';
const EXISTING_ORG_HOUR_INDEX_NAME = 'IDX_auto_routing_usage_hourly_org_hour';
const ORG_HOUR_PREDICATE = `"auto_routing_usage_hourly"."organization_numeric_id" IS NOT NULL`;

type WhereQuery = { sql: string; params: unknown[] };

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
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

/**
 * Deterministic model of an hour-equality or hour-range lookup on
 * auto_routing_usage_hourly with no user or organization filter. A B-tree
 * visits O(log N) index pages plus the matching rows, while a BRIN index whose
 * block ranges degraded under out-of-order historical rebuilds must scan every
 * block range overlapping the predicate, in the worst case the whole table.
 */
function hourLookupWork(
  indexed: boolean,
  totalRows: number,
  matchingRows: number,
  degradedBrinRowsScanned: number
): number {
  if (indexed) return Math.ceil(Math.log2(totalRows + 1)) + matchingRows;
  return degradedBrinRowsScanned;
}

describe('auto_routing_usage_hourly hour B-tree index', () => {
  it('declares the concurrent non-unique B-tree index in the schema', () => {
    const indexes = indexDefinitions(schema.auto_routing_usage_hourly);

    const hourBtreeIndex = indexes.get(INDEX_NAME);
    expect(hourBtreeIndex).toEqual({
      columns: ['hour'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the existing auto_routing_usage_hourly indexes unchanged', () => {
    const indexes = indexDefinitions(schema.auto_routing_usage_hourly);

    expect(indexes.get(EXISTING_BRIN_INDEX_NAME)).toEqual({
      columns: ['hour'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get(EXISTING_USER_HOUR_INDEX_NAME)).toEqual({
      columns: ['user_numeric_id', 'hour'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get(EXISTING_ORG_HOUR_INDEX_NAME)).toEqual({
      columns: ['organization_numeric_id', 'hour'],
      unique: false,
      concurrently: undefined,
      where: { sql: ORG_HOUR_PREDICATE, params: [] },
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
    const hourlyIndexes = Object.keys(
      currentSnapshot.tables['public.auto_routing_usage_hourly']?.indexes ?? {}
    );
    expect(hourlyIndexes).toEqual(
      expect.arrayContaining([
        EXISTING_BRIN_INDEX_NAME,
        INDEX_NAME,
        EXISTING_USER_HOUR_INDEX_NAME,
        EXISTING_ORG_HOUR_INDEX_NAME,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "auto_routing_usage_hourly" USING btree ("hour");`,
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

  it('bounds hour-only lookup scan work under degraded BRIN correlation', () => {
    const hourlyIndexes = indexDefinitions(schema.auto_routing_usage_hourly);
    const hourBtreeIndex = hourlyIndexes.get(INDEX_NAME);
    const indexed =
      hourBtreeIndex?.concurrently === true &&
      hourBtreeIndex.columns.length === 1 &&
      hourBtreeIndex.columns[0] === 'hour' &&
      hourBtreeIndex.where === null;

    const totalRows = 10_000_000;
    const matchingRows = 500;
    const degradedBrinRowsScanned = totalRows;

    const unindexedWork = hourLookupWork(false, totalRows, matchingRows, degradedBrinRowsScanned);
    const indexedWork = hourLookupWork(true, totalRows, matchingRows, degradedBrinRowsScanned);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(Math.ceil(Math.log2(totalRows + 1)) + matchingRows);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);

    const actualWork = hourLookupWork(indexed, totalRows, matchingRows, degradedBrinRowsScanned);
    expect(actualWork).toBe(indexedWork);
  });
});
