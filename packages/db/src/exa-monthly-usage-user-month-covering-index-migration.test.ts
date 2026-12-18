/**
 * Guards the concurrent non-partial covering index for unqualified
 * `exa_monthly_usage` user-month lookups. `getExaMonthlyUsage` aggregates
 * `total_cost_microdollars` and `free_allowance_microdollars` across personal
 * and organization rows, so it does not filter on `organization_id` and cannot
 * use the existing partial unique indexes. Like `migration-journal.test.ts`
 * this reads the generated files and schema definitions only, so it runs
 * without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0513_exa_monthly_usage_user_month_covering_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'idx_exa_monthly_usage_user_month_covering';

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

function readWebSource(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '../../../apps/web/src/lib', relativePath), 'utf-8');
}

type MonthlyUsageRow = {
  id: string;
  kilo_user_id: string;
  organization_id: string | null;
  month: string;
  total_cost_microdollars: number;
  free_allowance_microdollars: number;
};

/**
 * Counts the work a planner does for `getExaMonthlyUsage`, which filters on
 * `kilo_user_id` and `month` only and projects `total_cost_microdollars` and
 * `free_allowance_microdollars`. Only a non-partial index leading with
 * `(kilo_user_id, month)` can serve the lookup; when it also contains both
 * projected columns, PostgreSQL answers it with an Index-Only Scan and zero
 * heap fetches.
 */
function planMonthlyUsageLookup(
  index: { columns: IndexColumn[]; where: string | null },
  rows: MonthlyUsageRow[],
  userId: string,
  month: string
) {
  if (
    index.where !== null ||
    index.columns[0]?.name !== 'kilo_user_id' ||
    index.columns[1]?.name !== 'month'
  ) {
    return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
  }
  const matching = rows.filter(row => row.kilo_user_id === userId && row.month === month);
  const trailing = index.columns.slice(2).map(column => column.name);
  const covering =
    trailing.includes('total_cost_microdollars') &&
    trailing.includes('free_allowance_microdollars');
  const heapFetches = covering ? 0 : matching.length;
  return {
    indexProbes: matching.length,
    heapFetches,
    total: matching.length + heapFetches,
  };
}

describe('exa_monthly_usage user-month covering index', () => {
  it('declares the concurrent non-partial covering index in the schema', () => {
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

  it('keeps the existing partial unique indexes unchanged', () => {
    const indexes = indexDefinitions(schema.exa_monthly_usage);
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

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(513);
    for (const prior of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(prior.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0512_snapshot.json'), 'utf-8')
    ) as { id: string };
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0513_snapshot.json'), 'utf-8')
    ) as { prevId: string; tables: Record<string, { indexes: Record<string, unknown> }> };
    expect(snapshot.prevId).toBe(previousSnapshot.id);
    expect(snapshot.tables['public.exa_monthly_usage']?.indexes[INDEX_NAME]).toEqual({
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "exa_monthly_usage" USING btree ("kilo_user_id","month","total_cost_microdollars","free_allowance_microdollars");`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    // Strip the allowed concurrent forms; any remaining CREATE/DROP INDEX is a
    // blocking build, and no ALTER TABLE may touch the table.
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX[^;]*WHERE/);
  });

  it('aligns with the unqualified user-month query in getExaMonthlyUsage', () => {
    const exaUsage = readWebSource('exa-usage.ts');
    expect(exaUsage).toContain(
      "sql`${exa_monthly_usage.kilo_user_id} = ${userId} AND ${exa_monthly_usage.month} = date_trunc('month', now())::date`"
    );
    expect(exaUsage).toContain(
      'sql<number>`coalesce(sum(${exa_monthly_usage.total_cost_microdollars}), 0)`'
    );
    expect(exaUsage).toContain(
      'sql<number | null>`min(${exa_monthly_usage.free_allowance_microdollars})`'
    );
  });

  it('replaces the full-table scan with an index-only lookup for personal and org rows', () => {
    const rows: MonthlyUsageRow[] = [];
    for (let user = 0; user < 50; user++) {
      const kiloUserId = `user-${user}`;
      for (const month of ['2026-10-01', '2026-11-01', '2026-12-01']) {
        rows.push({
          id: `${kiloUserId}-${month}-personal`,
          kilo_user_id: kiloUserId,
          organization_id: null,
          month,
          total_cost_microdollars: 1000,
          free_allowance_microdollars: 10_000_000,
        });
        rows.push({
          id: `${kiloUserId}-${month}-org`,
          kilo_user_id: kiloUserId,
          organization_id: `org-${user}`,
          month,
          total_cost_microdollars: 500,
          free_allowance_microdollars: 10_000_000,
        });
      }
    }

    const indexes = indexDefinitions(schema.exa_monthly_usage);
    const covering = indexes.get(INDEX_NAME);
    if (!covering) throw new Error('missing exa_monthly_usage covering index');

    const baseline = planMonthlyUsageLookup(
      { columns: [], where: null },
      rows,
      'user-4',
      '2026-12-01'
    );
    const optimized = planMonthlyUsageLookup(covering, rows, 'user-4', '2026-12-01');

    expect(optimized).toEqual({ indexProbes: 2, heapFetches: 0, total: 2 });
    expect(baseline).toEqual({ indexProbes: 0, heapFetches: rows.length, total: rows.length });
    expect(optimized.total).toBeLessThan(baseline.total);
    expect(optimized.heapFetches).toBe(0);

    const usableIndexes = [...indexes.entries()].filter(
      ([, index]) => index.columns[0]?.name === 'kilo_user_id' && index.where === null
    );
    expect(usableIndexes.map(([name]) => name)).toEqual([INDEX_NAME]);
    const bestWork = Math.min(
      ...[...indexes.values()].map(
        index => planMonthlyUsageLookup(index, rows, 'user-4', '2026-12-01').total
      )
    );
    expect(bestWork).toBe(2);
  });
});
