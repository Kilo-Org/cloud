/**
 * Guards the concurrent covering index on
 * `exa_monthly_usage(kilo_user_id, month, total_cost_microdollars,
 * free_allowance_microdollars)` used by the synchronous Exa proxy allowance
 * check. Like `migration-journal.test.ts` this reads the generated files and
 * schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0486_exa_monthly_usage_user_month_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'idx_exa_monthly_usage_user_month';

type WhereQuery = { sql: string; params: unknown[] };

function findIndexDefinition(table: PgTable, name: string) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const index = config.indexes.find(candidate => candidate.config.name === name);
  if (!index) return null;
  const where = index.config.where;
  return {
    columns: index.config.columns.map(column => (column as { name: string }).name),
    unique: index.config.unique,
    concurrently: index.config.concurrently,
    where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
  };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readWebSource(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '../../../apps/web/src/lib', relativePath), 'utf-8');
}

describe('exa_monthly_usage user-month covering index', () => {
  it('declares a non-partial concurrent covering index in the schema', () => {
    const index = findIndexDefinition(schema.exa_monthly_usage, INDEX_NAME);
    expect(index).toEqual({
      columns: ['kilo_user_id', 'month', 'total_cost_microdollars', 'free_allowance_microdollars'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the existing partial unique indexes unchanged', () => {
    const personal = findIndexDefinition(
      schema.exa_monthly_usage,
      'idx_exa_monthly_usage_personal'
    );
    expect(personal).toEqual({
      columns: ['kilo_user_id', 'month'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: '"exa_monthly_usage"."organization_id" is null',
        params: [],
      },
    });

    const org = findIndexDefinition(schema.exa_monthly_usage, 'idx_exa_monthly_usage_org');
    expect(org).toEqual({
      columns: ['kilo_user_id', 'organization_id', 'month'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: '"exa_monthly_usage"."organization_id" is not null',
        params: [],
      },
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

  it('breaks out retry-safe concurrent index build with no blocking DDL', () => {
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

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('matches the covering columns to getExaMonthlyUsage', () => {
    const source = readWebSource('exa-usage.ts');
    expect(source).toContain('coalesce(sum(${exa_monthly_usage.total_cost_microdollars}), 0)');
    expect(source).toContain('min(${exa_monthly_usage.free_allowance_microdollars})');
    expect(source).toContain('${exa_monthly_usage.kilo_user_id} = ${userId}');
    expect(source).toContain("${exa_monthly_usage.month} = date_trunc('month', now())::date");
  });
});
