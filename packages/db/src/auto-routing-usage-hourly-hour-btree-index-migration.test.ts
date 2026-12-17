/**
 * Guards the concurrent unconditional B-tree index for hour-scoped queries on
 * `auto_routing_usage_hourly`: `IDX_auto_routing_usage_hourly_hour_btree`.
 * The table's older BRIN index degrades after out-of-order historical
 * DELETE+INSERT rebuilds widen its page ranges. Like `migration-journal.test.ts`
 * this reads generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0496_auto_routing_usage_hourly_hour_btree_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_auto_routing_usage_hourly_hour_btree';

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
          method: (index.config as { method?: string }).method ?? 'btree',
          where: where ? dialect.sqlToQuery(where).sql : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type HourlyRow = { hour: number };

/**
 * Deterministic model of planner work for an hour predicate. A B-tree leading
 * with `hour` does O(log N + K) work; a BRIN index whose page ranges span all
 * hours because historical rows were rebuilt out of order reads every page in
 * a matching range; anything else sequentially scans the table.
 */
function planHourLookup(
  index: { columns: IndexColumn[]; method: string; where: string | null } | undefined,
  rows: HourlyRow[],
  matches: (hour: number) => boolean,
  pageSize: number
) {
  const matchingRows = rows.filter(row => matches(row.hour)).length;
  if (!index || index.columns[0]?.name !== 'hour' || index.where !== null) {
    return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
  }
  if (index.method === 'btree') {
    const probes = Math.ceil(Math.log2(Math.max(rows.length, 2))) + matchingRows;
    return { indexProbes: probes, heapFetches: matchingRows, total: probes };
  }
  if (index.method === 'brin') {
    let scannedRows = 0;
    for (let start = 0; start < rows.length; start += pageSize) {
      const page = rows.slice(start, start + pageSize);
      if (page.length === 0) continue;
      const hours = page.map(row => row.hour);
      const min = Math.min(...hours);
      const max = Math.max(...hours);
      let pageMatches = false;
      for (let hour = min; hour <= max; hour++) {
        if (matches(hour)) {
          pageMatches = true;
          break;
        }
      }
      if (pageMatches) scannedRows += page.length;
    }
    return { indexProbes: scannedRows, heapFetches: scannedRows, total: scannedRows };
  }
  return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
}

describe('auto_routing_usage_hourly hour btree index', () => {
  it('declares the concurrent unconditional btree index on hour', () => {
    const indexes = indexDefinitions(schema.auto_routing_usage_hourly);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'hour', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
  });

  it('keeps every existing index and column unchanged', () => {
    const indexes = indexDefinitions(schema.auto_routing_usage_hourly);
    expect([...indexes.keys()]).toEqual([
      'IDX_auto_routing_usage_hourly_hour',
      INDEX_NAME,
      'IDX_auto_routing_usage_hourly_user_hour',
      'IDX_auto_routing_usage_hourly_org_hour',
    ]);
    expect(indexes.get('IDX_auto_routing_usage_hourly_hour')).toEqual({
      columns: [{ name: 'hour', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      method: 'brin',
      where: null,
    });
    expect(indexes.get('IDX_auto_routing_usage_hourly_user_hour')).toEqual({
      columns: [
        { name: 'user_numeric_id', order: 'asc', nulls: 'last' },
        { name: 'hour', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_auto_routing_usage_hourly_org_hour')).toEqual({
      columns: [
        { name: 'organization_numeric_id', order: 'asc', nulls: 'last' },
        { name: 'hour', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      method: 'btree',
      where: `"auto_routing_usage_hourly"."organization_numeric_id" IS NOT NULL`,
    });

    const columns = getTableConfig(schema.auto_routing_usage_hourly).columns.map(
      column => column.name
    );
    expect(columns).toContain('hour');
    expect(columns).toContain('auto_answer_count');
    expect(columns).toContain('auto_answer_cost_microdollars');
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(496);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0495_web_session_revoked_sessions_kilo_user_id_index');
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
    expect(currentSnapshot.tables['public.auto_routing_usage_hourly']?.indexes[INDEX_NAME]).toEqual(
      {
        name: INDEX_NAME,
        columns: [{ expression: 'hour', isExpression: false, asc: true, nulls: 'last' }],
        isUnique: false,
        concurrently: true,
        method: 'btree',
        with: {},
      }
    );
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
    expect(journal.entries.at(-1)?.tag).toBe(MIGRATION_TAG);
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('bounds hour point and range work after out-of-order rebuilds instead of degrading to a BRIN scan', () => {
    // 10,000 rows over 100 hours, where each 100-row heap page holds one row
    // from every hour because historical DELETE+INSERT rebuilds recycled pages
    // out of order. Every BRIN page range spans [0, 99].
    const hourCount = 100;
    const rowsPerHour = 100;
    const pageSize = 100;
    const rows: HourlyRow[] = [];
    for (let row = 0; row < hourCount * rowsPerHour; row++) {
      rows.push({ hour: row % hourCount });
    }

    const indexes = indexDefinitions(schema.auto_routing_usage_hourly);
    const btree = indexes.get(INDEX_NAME);
    const brin = indexes.get('IDX_auto_routing_usage_hourly_hour');

    const point = (hour: number) => (candidate: number) => candidate === hour;
    const range = (from: number, to: number) => (candidate: number) =>
      candidate >= from && candidate <= to;

    const pointWork = planHourLookup(btree, rows, point(42), pageSize);
    const brinPointWork = planHourLookup(brin, rows, point(42), pageSize);
    const rangeWork = planHourLookup(btree, rows, range(40, 44), pageSize);
    const brinRangeWork = planHourLookup(brin, rows, range(40, 44), pageSize);

    expect(btree?.method).toBe('btree');
    expect(brin?.method).toBe('brin');
    expect(pointWork.heapFetches).toBe(rowsPerHour);
    expect(pointWork.total).toBeLessThan(rows.length / 20);
    expect(brinPointWork.total).toBe(rows.length);
    expect(rangeWork.heapFetches).toBe(rowsPerHour * 5);
    expect(rangeWork.total).toBeLessThan(rows.length / 10);
    expect(brinRangeWork.total).toBe(rows.length);
  });
});
