/**
 * Guards the concurrent covering index for bounded usage-segment lookups:
 * `IDX_container_usage_segment_interval_received` on
 * `container_usage_segment (interval_id, received_at)`.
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

const MIGRATION_TAG = '0571_cloud_usage_segment_interval_received_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_container_usage_segment_interval_received';
const EXISTING_INDEX_NAME = 'IDX_container_usage_segment_received';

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

type SegmentRow = { interval_id: string; received_at: number };
type IntervalSegmentLookup = { interval_id: string; start: number; end: number };

/**
 * Deterministic structural work model. A usable concurrent index leading with
 * `interval_id` and `received_at` bounds each interval probe to its matching
 * rows; without it PostgreSQL scans and sorts the whole segment table.
 */
function lookupWork(
  indexes: Map<string, DeclaredIndex>,
  rows: readonly SegmentRow[],
  lookups: readonly IntervalSegmentLookup[]
): { indexEntries: number; sortWork: number; total: number } {
  const index = indexes.get(INDEX_NAME);
  const boundsByInterval =
    index?.concurrently === true &&
    index.where === null &&
    index.columns[0]?.name === 'interval_id' &&
    index.columns[1]?.name === 'received_at'
      ? true
      : false;

  let indexEntries = 0;
  let sortWork = 0;
  for (const lookup of lookups) {
    const matching = rows.filter(row => row.interval_id === lookup.interval_id);
    const inRange = matching.filter(
      row => row.received_at >= lookup.start && row.received_at <= lookup.end
    );
    if (boundsByInterval) {
      indexEntries += inRange.length;
    } else {
      indexEntries += rows.length;
      sortWork += Math.max(0, matching.length - 1);
    }
  }
  return { indexEntries, sortWork, total: indexEntries + sortWork };
}

describe('container_usage_segment interval_received index', () => {
  it('declares the concurrent interval_id and received_at index', () => {
    const indexes = indexDefinitions(schema.container_usage_segment);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'interval_id', order: 'asc', nulls: 'last' },
        { name: 'received_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the existing segment received_at index unchanged', () => {
    const indexes = indexDefinitions(schema.container_usage_segment);
    expect([...indexes.keys()]).toEqual([EXISTING_INDEX_NAME, INDEX_NAME]);
    expect(indexes.get(EXISTING_INDEX_NAME)).toEqual({
      columns: [{ name: 'received_at', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });
  });

  it('bounds interval segment lookups to the matching interval rows', () => {
    const indexes = indexDefinitions(schema.container_usage_segment);
    const rows: SegmentRow[] = [];
    for (let i = 0; i < 600; i++) {
      rows.push({ interval_id: `interval-${i % 30}`, received_at: i });
    }
    const work = lookupWork(indexes, rows, [
      { interval_id: 'interval-1', start: 10, end: 200 },
      { interval_id: 'interval-2', start: 10, end: 200 },
    ]);
    expect(work.sortWork).toBe(0);
    expect(work.indexEntries).toBeLessThan(rows.length);
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(571);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0570_organization_seats_purchases_lookup_indexes');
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
    expect(currentSnapshot.tables['public.container_usage_segment']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'interval_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'received_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(
      currentSnapshot.tables['public.container_usage_segment']?.indexes[EXISTING_INDEX_NAME]
    ).toEqual({
      name: EXISTING_INDEX_NAME,
      columns: [{ expression: 'received_at', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      concurrently: false,
      method: 'btree',
      with: {},
    });
    expect(
      currentSnapshot.tables['public.organization_seats_purchases']?.indexes[
        'IDX_organization_seats_org_ended_expires_at'
      ]
    ).toBeDefined();
    expect(
      currentSnapshot.tables['public.organization_seats_purchases']?.indexes[
        'IDX_organization_seats_org_sub_active_created_at'
      ]
    ).toBeDefined();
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "container_usage_segment" USING btree ("interval_id","received_at");`,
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
