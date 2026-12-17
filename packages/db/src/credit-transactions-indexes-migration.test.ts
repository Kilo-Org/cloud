/**
 * Guards the concurrent partial indexes added to `credit_transactions` for
 * KiloPass hosting deductions and organization paid-credit lookups. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0485_credit_transactions_kilo_pass_and_org_balance_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions() {
  const config = getTableConfig(schema.credit_transactions);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => (column as { name: string }).name),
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

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, relativePath), 'utf-8');
}

describe('credit_transactions KiloPass and organization balance indexes', () => {
  it('declares both partial indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions();

    const kiloclaw = indexes.get('IDX_credit_transactions_user_kiloclaw_deductions');
    expect(kiloclaw?.columns).toEqual(['kilo_user_id', 'created_at', 'amount_microdollars']);
    expect(kiloclaw?.unique).toBe(false);
    expect(kiloclaw?.concurrently).toBe(true);
    expect(kiloclaw?.where?.params).toEqual([]);
    expect(kiloclaw?.where?.sql).toBe(
      '"credit_transactions"."organization_id" IS NULL AND "credit_transactions"."amount_microdollars" < 0 AND "credit_transactions"."credit_category" LIKE \'kiloclaw-subscription%\''
    );

    const orgCredits = indexes.get('IDX_credit_transactions_org_positive_credits');
    expect(orgCredits?.columns).toEqual(['organization_id', 'is_free']);
    expect(orgCredits?.unique).toBe(false);
    expect(orgCredits?.concurrently).toBe(true);
    expect(orgCredits?.where?.params).toEqual([]);
    expect(orgCredits?.where?.sql).toBe(
      '"credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."amount_microdollars" > 0'
    );
  });

  it('keeps the existing indexes unchanged', () => {
    const indexes = indexDefinitions();
    expect(indexes.get('IDX_credit_transactions_kilo_user_id')?.columns).toEqual(['kilo_user_id']);
    expect(indexes.get('IDX_credit_transactions_organization_id')?.columns).toEqual([
      'organization_id',
    ]);
    expect(indexes.get('IDX_credit_transactions_created_at')?.columns).toEqual(['created_at']);
    expect(indexes.get('IDX_credit_transactions_is_free')?.columns).toEqual(['is_free']);
    expect(indexes.get('IDX_credit_transactions_source_transaction_id')?.concurrently).toBe(true);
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_user_kiloclaw_deductions";',
      'CREATE INDEX CONCURRENTLY "IDX_credit_transactions_user_kiloclaw_deductions" ON "credit_transactions" USING btree ("kilo_user_id","created_at","amount_microdollars") WHERE "credit_transactions"."organization_id" IS NULL AND "credit_transactions"."amount_microdollars" < 0 AND "credit_transactions"."credit_category" LIKE \'kiloclaw-subscription%\';',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_org_positive_credits";',
      'CREATE INDEX CONCURRENTLY "IDX_credit_transactions_org_positive_credits" ON "credit_transactions" USING btree ("organization_id","is_free") WHERE "credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."amount_microdollars" > 0;',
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
  });

  it('matches the partial index predicates to the production query predicates', () => {
    const hosting = readSource('../../../apps/web/src/routers/kilo-pass-router.ts');
    expect(hosting).toContain('isNull(credit_transactions.organization_id)');
    expect(hosting).toContain('sql`${credit_transactions.amount_microdollars} < 0`');
    expect(hosting).toContain(
      "sql`${credit_transactions.credit_category} LIKE 'kiloclaw-subscription%'`"
    );

    const accountAccess = readSource('../../worker-utils/src/account-access.ts');
    expect(accountAccess).toContain('from ${credit_transactions} paid');
    expect(accountAccess).toContain('and paid.organization_id is not null');
    expect(accountAccess).toContain('and paid.is_free = false');
    expect(accountAccess).toContain('and paid.amount_microdollars > 0');
  });
});
