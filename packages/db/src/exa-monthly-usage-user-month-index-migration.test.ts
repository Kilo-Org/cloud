/**
 * Guards the non-partial concurrent index for monthly Exa allowance lookups:
 * `idx_exa_monthly_usage_user_month` on `exa_monthly_usage (kilo_user_id, month)`.
 * `getExaMonthlyUsage` aggregates personal and organization rows without an
 * `organization_id` predicate, so PostgreSQL cannot use the existing partial
 * unique indexes and otherwise sequential-scans the table on every request.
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

const MIGRATION_TAG = '0519_exa_monthly_usage_user_month_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'idx_exa_monthly_usage_user_month';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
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
        concurrently: index.config.concurrently ?? false,
        where: where ? dialect.sqlToQuery(where) : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type UsageRow = {
  kilo_user_id: string;
  organization_id: string | null;
  month: string;
  total_cost_microdollars: number;
};

/**
 * Deterministic structural planner model for getExaMonthlyUsage:
 * `WHERE kilo_user_id = $1 AND month = $2` with no organization_id predicate.
 * A partial index conditioned on organization_id is unusable under that query.
 */
function monthlyLookupWork(
  indexes: Map<string, DeclaredIndex>,
  rows: UsageRow[],
  kiloUserId: string,
  month: string
): { work: number; usedIndex: boolean; usage: number } {
  const usableIndex = [...indexes.values()].find(
    index =>
      index.where === null &&
      index.columns.length === 2 &&
      index.columns[0]?.name === 'kilo_user_id' &&
      index.columns[1]?.name === 'month'
  );
  const matched = rows.filter(row => row.kilo_user_id === kiloUserId && row.month === month);
  const usage = matched.reduce((total, row) => total + row.total_cost_microdollars, 0);

  if (usableIndex) {
    return { work: matched.length + 1, usedIndex: true, usage };
  }
  return { work: rows.length, usedIndex: false, usage };
}

describe('exa_monthly_usage user-month index', () => {
  it('declares a non-partial non-unique concurrent index on kilo_user_id and month', () => {
    const indexes = indexDefinitions(schema.exa_monthly_usage);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'month', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('preserves the existing partial unique indexes and excludes counter columns', () => {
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
      concurrently: false,
      where: { sql: `"exa_monthly_usage"."organization_id" is null`, params: [] },
    });
    expect(indexes.get('idx_exa_monthly_usage_org')).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'month', order: 'asc', nulls: 'last' },
      ],
      unique: true,
      concurrently: false,
      where: { sql: `"exa_monthly_usage"."organization_id" is not null`, params: [] },
    });
    // Excluding frequently updated counter columns keeps HOT updates possible.
    expect(indexes.get(INDEX_NAME)?.columns.map(column => column.name)).toEqual([
      'kilo_user_id',
      'month',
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
    expect(entry.idx).toBe(519);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0518_cloud_agent_profile_activity_and_repo_binding_indexes');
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
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "exa_monthly_usage" USING btree ("kilo_user_id","month");`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*WHERE/);
  });

  it('turns the monthly allowance lookup from a table scan into an index probe', () => {
    const rows: UsageRow[] = [];
    for (let user = 0; user < 500; user++) {
      for (let month = 1; month <= 12; month++) {
        rows.push({
          kilo_user_id: `user-${user}`,
          organization_id: month % 2 === 0 ? null : 'org-1',
          month: `2026-${month.toString().padStart(2, '0')}-01`,
          total_cost_microdollars: 100,
        });
      }
    }
    // A second row for the same user-month (personal + organization) must aggregate.
    rows.push({
      kilo_user_id: 'user-7',
      organization_id: 'org-2',
      month: '2026-03-01',
      total_cost_microdollars: 250,
    });

    const indexes = indexDefinitions(schema.exa_monthly_usage);
    const indexed = monthlyLookupWork(indexes, rows, 'user-7', '2026-03-01');
    const unindexed = monthlyLookupWork(new Map(), rows, 'user-7', '2026-03-01');

    expect(indexed.usedIndex).toBe(true);
    expect(indexed.usage).toBe(350);
    expect(indexed.usage).toBe(unindexed.usage);
    expect(indexed.work).toBe(3);
    expect(unindexed.usedIndex).toBe(false);
    expect(unindexed.work).toBe(rows.length);
    expect(indexed.work).toBeLessThan(unindexed.work / 1000);
  });
});
