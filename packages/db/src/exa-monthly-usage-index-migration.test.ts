/**
 * Guards the non-partial concurrent covering index for unfiltered
 * `exa_monthly_usage` lookups:
 * `idx_exa_monthly_usage_user_month` on `exa_monthly_usage`
 * (`kilo_user_id`, `month`, `total_cost_microdollars`, `free_allowance_microdollars`).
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

const MIGRATION_TAG = '0492_exa_monthly_usage_user_month_covering_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'idx_exa_monthly_usage_user_month';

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

type MonthlyUsageRow = {
  kilo_user_id: string;
  organization_id: string | null;
  month: string;
  total_cost_microdollars: number;
  free_allowance_microdollars: number;
};

const COVERED_COLUMNS = new Set(['total_cost_microdollars', 'free_allowance_microdollars']);

/**
 * Counts the work a planner does for the unfiltered monthly aggregation
 * `WHERE kilo_user_id = $1 AND month = $2` over both personal and org rows.
 *
 * Only an index with no partial predicate whose leading columns are
 * `(kilo_user_id, month)` can serve this query; otherwise PostgreSQL scans the
 * whole table. A covering index carrying both aggregated columns avoids heap
 * fetches entirely, while a non-covering index still needs one heap fetch per
 * matching row.
 */
function planMonthlyUsageAggregation(
  index: { columns: IndexColumn[]; where: string | null },
  rows: MonthlyUsageRow[],
  userId: string,
  month: string
) {
  const usable =
    index.where === null &&
    index.columns[0]?.name === 'kilo_user_id' &&
    index.columns[1]?.name === 'month';
  if (!usable) {
    return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
  }
  const matching = rows.filter(row => row.kilo_user_id === userId && row.month === month);
  const covering =
    index.columns.every(
      column =>
        column.name === 'kilo_user_id' ||
        column.name === 'month' ||
        COVERED_COLUMNS.has(column.name)
    ) && [...COVERED_COLUMNS].every(column => index.columns.some(c => c.name === column));
  const heapFetches = covering ? 0 : matching.length;
  return {
    indexProbes: matching.length,
    heapFetches,
    total: matching.length + heapFetches,
  };
}

describe('exa monthly usage user-month covering index', () => {
  it('declares the concurrent non-partial covering index', () => {
    const indexes = indexDefinitions(schema.exa_monthly_usage);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'month', order: 'asc', nulls: 'last' },
        { name: 'total_cost_microdollars', order: 'asc', nulls: 'last' },
        { name: 'free_allowance_microdollars', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps both partial unique indexes unchanged for upsert targets', () => {
    const indexes = indexDefinitions(schema.exa_monthly_usage);
    expect([...indexes.keys()]).toEqual([
      'idx_exa_monthly_usage_personal',
      'idx_exa_monthly_usage_org',
      INDEX_NAME,
    ]);

    expect(indexes.get('idx_exa_monthly_usage_personal')).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'month', order: 'asc', nulls: 'last' },
      ],
      unique: true,
      concurrently: undefined,
      where: '"exa_monthly_usage"."organization_id" is null',
    });
    expect(indexes.get('idx_exa_monthly_usage_org')).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'month', order: 'asc', nulls: 'last' },
      ],
      unique: true,
      concurrently: undefined,
      where: '"exa_monthly_usage"."organization_id" is not null',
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
    expect(entry.idx).toBe(492);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0491_bouncer_usage_event_outbox_retention_indexes');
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
    expect(currentSnapshot.tables['public.exa_monthly_usage']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'month', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'total_cost_microdollars', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: 'free_allowance_microdollars',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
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
    const expectedCreate =
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "exa_monthly_usage" USING btree (` +
      '"kilo_user_id","month","total_cost_microdollars","free_allowance_microdollars");';
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      expectedCreate,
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

  it('serves unfiltered monthly aggregation via an index-only scan', () => {
    const rows: MonthlyUsageRow[] = [];
    for (let user = 0; user < 10; user++) {
      for (let month = 0; month < 6; month++) {
        rows.push({
          kilo_user_id: `user-${user}`,
          organization_id: month % 2 === 0 ? null : `org-${user}`,
          month: `2026-${String(month + 1).padStart(2, '0')}-01`,
          total_cost_microdollars: 1000,
          free_allowance_microdollars: 10_000_000,
        });
      }
    }

    const indexes = indexDefinitions(schema.exa_monthly_usage);
    const covering = indexes.get(INDEX_NAME);
    const partialPersonal = indexes.get('idx_exa_monthly_usage_personal');
    const partialOrg = indexes.get('idx_exa_monthly_usage_org');
    if (!covering || !partialPersonal || !partialOrg) {
      throw new Error('missing exa monthly usage index');
    }

    expect(rows).toHaveLength(60);
    expect(planMonthlyUsageAggregation(covering, rows, 'user-3', '2026-03-01')).toEqual({
      indexProbes: 1,
      heapFetches: 0,
      total: 1,
    });
    expect(planMonthlyUsageAggregation(partialPersonal, rows, 'user-3', '2026-03-01')).toEqual({
      indexProbes: 0,
      heapFetches: 60,
      total: 60,
    });
    expect(planMonthlyUsageAggregation(partialOrg, rows, 'user-3', '2026-03-01')).toEqual({
      indexProbes: 0,
      heapFetches: 60,
      total: 60,
    });

    const best = Math.min(
      ...[...indexes.values()].map(
        index => planMonthlyUsageAggregation(index, rows, 'user-3', '2026-03-01').total
      )
    );
    expect(best).toBe(1);
    expect(best).toBeLessThan(rows.length / 10);
  });
});
