/**
 * Guards the covering concurrent index for Exa monthly usage lookups:
 * `idx_exa_monthly_usage_user_month`. Like `migration-journal.test.ts` this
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

const MIGRATION_TAG = '0489_exa_monthly_usage_covering_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'idx_exa_monthly_usage_user_month';

type WhereQuery = { sql: string; params: unknown[] };

type SyntheticExaMonthlyUsage = {
  id: string;
  kilo_user_id: string;
  organization_id: string | null;
  month: string;
  total_cost_microdollars: number;
  free_allowance_microdollars: number;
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
 * Models the work required to answer `getExaMonthlyUsage` for one user-month.
 * An index prefixed by (kilo_user_id, month) visits only matching rows and,
 * when both aggregated columns are covered, serves them without heap fetches.
 * Without such an index PostgreSQL scans every row of the table.
 */
function monthlyUsageWorkCount(
  index: { where: WhereQuery | null; columns: string[] } | undefined,
  rows: SyntheticExaMonthlyUsage[],
  lookup: { kilo_user_id: string; month: string },
  aggregateColumns: string[]
) {
  if (!index) return { rowVisits: rows.length, heapFetches: rows.length };
  if (index.where) throw new Error('non-partial index expected');
  const [first, second] = index.columns;
  if (first !== 'kilo_user_id' || second !== 'month') {
    throw new Error('index must be prefixed by (kilo_user_id, month)');
  }
  const matching = rows.filter(
    row => row.kilo_user_id === lookup.kilo_user_id && row.month === lookup.month
  );
  const coversAggregates = aggregateColumns.every(column => index.columns.includes(column));
  return { rowVisits: matching.length, heapFetches: coversAggregates ? 0 : matching.length };
}

describe('exa monthly usage covering index', () => {
  it('declares the non-partial concurrent covering index in the schema', () => {
    const indexes = indexDefinitions(schema.exa_monthly_usage);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['kilo_user_id', 'month', 'total_cost_microdollars', 'free_allowance_microdollars'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('leaves both partial unique indexes unchanged for upserts', () => {
    const indexes = indexDefinitions(schema.exa_monthly_usage);
    expect([...indexes.keys()]).toEqual([
      'idx_exa_monthly_usage_personal',
      'idx_exa_monthly_usage_org',
      INDEX_NAME,
    ]);
    expect(indexes.get('idx_exa_monthly_usage_personal')).toEqual({
      columns: ['kilo_user_id', 'month'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: '"exa_monthly_usage"."organization_id" is null',
        params: [],
      },
    });
    expect(indexes.get('idx_exa_monthly_usage_org')).toEqual({
      columns: ['kilo_user_id', 'organization_id', 'month'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: '"exa_monthly_usage"."organization_id" is not null',
        params: [],
      },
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
    expect(entry.idx).toBe(489);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0488_credit_transactions_refund_principal_indexes');
    for (const earlier of journal.entries.filter(candidate => candidate.idx < entry.idx)) {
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
      tables: Record<string, { indexes: Record<string, { columns: { expression: string }[] }> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const index = currentSnapshot.tables['public.exa_monthly_usage']?.indexes[INDEX_NAME];
    expect(index?.columns.map(column => column.expression)).toEqual([
      'kilo_user_id',
      'month',
      'total_cost_microdollars',
      'free_allowance_microdollars',
    ]);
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
    const latestSnapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as Parameters<
      typeof generateMigration
    >[0] & { id: string };
    const currentSchema = await Promise.resolve(generateDrizzleJson(schema, latestSnapshot.id));
    const pending = await generateMigration(latestSnapshot, currentSchema);

    expect(pending).toEqual([]);
  });

  it('breaks out a retry-safe concurrent index build with no blocking DDL', () => {
    const sql = readMigrationSql();
    const statements = sql.split('--> statement-breakpoint').map(statement => statement.trim());
    expect(statements).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "exa_monthly_usage" USING btree ("kilo_user_id","month","total_cost_microdollars","free_allowance_microdollars");`,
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

  it('serves cross-context monthly aggregation from the covering index only', () => {
    const rows: SyntheticExaMonthlyUsage[] = [];
    for (let index = 0; index < 5000; index++) {
      rows.push({
        id: `other-${index.toString().padStart(5, '0')}`,
        kilo_user_id: `user-${index}`,
        organization_id: index % 2 === 0 ? null : `org-${index}`,
        month: '2026-12-01',
        total_cost_microdollars: index,
        free_allowance_microdollars: 10_000_000,
      });
    }
    rows.push({
      id: 'target-personal',
      kilo_user_id: 'target-user',
      organization_id: null,
      month: '2026-12-01',
      total_cost_microdollars: 1200,
      free_allowance_microdollars: 10_000_000,
    });
    rows.push({
      id: 'target-org',
      kilo_user_id: 'target-user',
      organization_id: 'target-org',
      month: '2026-12-01',
      total_cost_microdollars: 800,
      free_allowance_microdollars: 10_000_000,
    });
    rows.push({
      id: 'target-previous-month',
      kilo_user_id: 'target-user',
      organization_id: null,
      month: '2026-11-01',
      total_cost_microdollars: 9999,
      free_allowance_microdollars: 10_000_000,
    });

    const index = indexDefinitions(schema.exa_monthly_usage).get(INDEX_NAME);
    const aggregateColumns = ['total_cost_microdollars', 'free_allowance_microdollars'];
    const work = monthlyUsageWorkCount(
      index,
      rows,
      { kilo_user_id: 'target-user', month: '2026-12-01' },
      aggregateColumns
    );
    const scanWork = monthlyUsageWorkCount(
      undefined,
      rows,
      { kilo_user_id: 'target-user', month: '2026-12-01' },
      aggregateColumns
    );

    expect(rows).toHaveLength(5003);
    expect(work).toEqual({ rowVisits: 2, heapFetches: 0 });
    expect(scanWork).toEqual({ rowVisits: 5003, heapFetches: 5003 });

    const usageSource = fs.readFileSync(
      path.join(__dirname, '../../../apps/web/src/lib/exa-usage.ts'),
      'utf-8'
    );
    expect(usageSource).toContain('exa_monthly_usage.kilo_user_id');
    expect(usageSource).toContain('exa_monthly_usage.month');
    expect(usageSource).toContain('sum(${exa_monthly_usage.total_cost_microdollars})');
    expect(usageSource).toContain('min(${exa_monthly_usage.free_allowance_microdollars})');
  });
});
