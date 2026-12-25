/**
 * Guards the concurrent composite index for per-interval segment time-window
 * lookups on container_usage_segment:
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

const MIGRATION_TAG = '0569_container_usage_segment_interval_received_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_container_usage_segment_interval_received';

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

function readJournal() {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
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

type SegmentRow = {
  interval_id: string;
  received_at: number;
};

/**
 * Deterministic structural work model for the correlated EXISTS probe used by
 * subject-window searches. A usable concurrent non-partial index leading with
 * `(interval_id, received_at)` probes only the target intervals, otherwise
 * PostgreSQL scans every segment row.
 */
function probeWork(
  indexes: Map<string, DeclaredIndex>,
  segments: SegmentRow[],
  intervalIds: string[],
  start: number,
  end: number
): number {
  const probeIndex = [...indexes.values()].find(
    index =>
      index.concurrently === true &&
      index.where === null &&
      index.columns[0]?.name === 'interval_id' &&
      index.columns[1]?.name === 'received_at' &&
      index.columns[1]?.order === 'asc'
  );
  if (probeIndex) {
    let work = 0;
    for (const intervalId of intervalIds) {
      work +=
        1 +
        segments.filter(
          row => row.interval_id === intervalId && row.received_at >= start && row.received_at < end
        ).length;
    }
    return work;
  }
  return segments.length;
}

describe('container usage segment interval_received index', () => {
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

  it('keeps existing container_usage_segment indexes and checks unchanged', () => {
    const indexes = indexDefinitions(schema.container_usage_segment);
    expect([...indexes.keys()]).toEqual(['IDX_container_usage_segment_received', INDEX_NAME]);
    expect(indexes.get('IDX_container_usage_segment_received')).toEqual({
      columns: [{ name: 'received_at', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });

    const tableConfig = getTableConfig(schema.container_usage_segment);
    expect(tableConfig.primaryKeys.map(primaryKey => primaryKey.columns.map(c => c.name))).toEqual([
      ['interval_id', 'seq'],
    ]);
    expect(tableConfig.checks.map(check => check.name).sort()).toEqual([
      'container_usage_segment_reported_seconds_nonnegative',
      'container_usage_segment_seq_positive',
      'container_usage_segment_usage_seconds_nonnegative',
      'container_usage_segment_usage_within_reported',
    ]);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(569);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0568_cloud_agent_code_reviews_owner_created_at_indexes');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(568);
    const currentSnapshot = readSnapshot(569);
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
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');

    const latestSnapshot = readSnapshot(latest.idx) as Parameters<typeof generateMigration>[0] & {
      id: string;
    };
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('reduces structural probe work for subject-window segment lookups', () => {
    const segments: SegmentRow[] = [];
    for (let interval = 0; interval < 100; interval++) {
      for (let seq = 0; seq < 10; seq++) {
        segments.push({
          interval_id: `interval-${interval}`,
          received_at: interval * 1000 + seq,
        });
      }
    }

    const indexes = indexDefinitions(schema.container_usage_segment);
    const targets = ['interval-42', 'interval-57'];
    const indexed = probeWork(indexes, segments, targets, 42_000, 43_000);
    const unindexed = probeWork(new Map(), segments, targets, 42_000, 43_000);

    expect(indexes.get(INDEX_NAME)?.concurrently).toBe(true);
    expect(indexed).toBeLessThan(unindexed / 10);
    expect(unindexed).toBe(segments.length);
  });
});
