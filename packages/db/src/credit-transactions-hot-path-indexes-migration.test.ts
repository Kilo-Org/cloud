/**
 * Guards the concurrent composite and partial indexes for the credit_transactions hot paths:
 * personal KiloClaw deduction totals, organization paid-credit evidence, and organization
 * positive credit expiration. Like `migration-journal.test.ts` this reads generated files and
 * schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0488_credit_transactions_hot_path_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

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

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, relativePath), 'utf-8');
}

describe('credit_transactions hot path indexes', () => {
  it('declares all three indexes as concurrent partial indexes in the schema', () => {
    const indexes = indexDefinitions(schema.credit_transactions);

    expect(indexes.get('IDX_credit_transactions_personal_kiloclaw_deductions')).toEqual({
      columns: ['kilo_user_id', 'created_at', 'amount_microdollars'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"credit_transactions"."organization_id" IS NULL AND "credit_transactions"."amount_microdollars" < 0 AND "credit_transactions"."credit_category" LIKE 'kiloclaw-subscription%'`,
        params: [],
      },
    });

    expect(indexes.get('IDX_credit_transactions_org_paid_positive')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."is_free" = false AND "credit_transactions"."amount_microdollars" > 0`,
        params: [],
      },
    });

    expect(indexes.get('IDX_credit_transactions_org_positive_expiry')).toEqual({
      columns: ['organization_id', 'expiry_date'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."amount_microdollars" > 0`,
        params: [],
      },
    });
  });

  it('keeps the existing indexes and unique constraints unchanged', () => {
    const indexes = indexDefinitions(schema.credit_transactions);
    expect(indexes.get('IDX_credit_transactions_kilo_user_id')).toEqual({
      columns: ['kilo_user_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_credit_transactions_organization_id')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_credit_transactions_created_at')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_credit_transactions_source_transaction_id')).toEqual({
      columns: ['source_transaction_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get('IDX_credit_transactions_unique_category')).toEqual({
      columns: ['kilo_user_id', 'credit_category'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: `"credit_transactions"."check_category_uniqueness" = TRUE`,
        params: [],
      },
    });
  });

  it('links the generated snapshot to the previous migration and preserves table shape', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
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
    expect(
      Object.keys(currentSnapshot.tables['public.credit_transactions']?.indexes ?? {})
    ).toEqual([
      'IDX_credit_transactions_created_at',
      'IDX_credit_transactions_is_free',
      'IDX_credit_transactions_kilo_user_id',
      'IDX_credit_transactions_credit_category',
      'IDX_credit_transactions_stripe_payment_id',
      'IDX_credit_transactions_original_transaction_id',
      'IDX_credit_transactions_coinbase_credit_block_id',
      'IDX_credit_transactions_organization_id',
      'IDX_credit_transactions_source_transaction_id',
      'IDX_credit_transactions_unique_category',
      'IDX_credit_transactions_personal_kiloclaw_deductions',
      'IDX_credit_transactions_org_paid_positive',
      'IDX_credit_transactions_org_positive_expiry',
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_personal_kiloclaw_deductions";',
      `CREATE INDEX CONCURRENTLY "IDX_credit_transactions_personal_kiloclaw_deductions" ON "credit_transactions" USING btree ("kilo_user_id","created_at","amount_microdollars") WHERE "credit_transactions"."organization_id" IS NULL AND "credit_transactions"."amount_microdollars" < 0 AND "credit_transactions"."credit_category" LIKE 'kiloclaw-subscription%';`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_org_paid_positive";',
      `CREATE INDEX CONCURRENTLY "IDX_credit_transactions_org_paid_positive" ON "credit_transactions" USING btree ("organization_id") WHERE "credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."is_free" = false AND "credit_transactions"."amount_microdollars" > 0;`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_org_positive_expiry";',
      `CREATE INDEX CONCURRENTLY "IDX_credit_transactions_org_positive_expiry" ON "credit_transactions" USING btree ("organization_id","expiry_date") WHERE "credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."amount_microdollars" > 0;`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS/);
  });

  it('matches the index keys and predicates to the hot path query predicates', () => {
    const kiloPassRouter = readSource('../../../apps/web/src/routers/kilo-pass-router.ts');
    expect(kiloPassRouter).toContain('isNull(credit_transactions.organization_id)');
    expect(kiloPassRouter).toContain('sql`${credit_transactions.amount_microdollars} < 0`');
    expect(kiloPassRouter).toContain(
      `sql\`\${credit_transactions.credit_category} LIKE 'kiloclaw-subscription%'\``
    );
    expect(kiloPassRouter).toContain(
      'sql`${credit_transactions.created_at} >= ${params.startInclusiveIso}`'
    );
    expect(kiloPassRouter).toContain(
      'sql`${credit_transactions.created_at} < ${params.endExclusiveIso}`'
    );

    const accountAccess = readSource('../../../packages/worker-utils/src/account-access.ts');
    expect(accountAccess).toContain('where paid.organization_id in ${organizationFamilyMemberIds}');
    expect(accountAccess).toContain('and paid.organization_id is not null');
    expect(accountAccess).toContain('and paid.is_free = false');
    expect(accountAccess).toContain('and paid.amount_microdollars > 0');

    const creditExpiration = readSource('./credit-expiration.ts');
    expect(creditExpiration).toContain('gt(creditTransactionsTable.amount_microdollars, 0)');
    expect(creditExpiration).toContain('isNotNull(creditTransactionsTable.expiry_date)');
    expect(creditExpiration).toContain('eq(creditTransactionsTable.organization_id, owner.id)');
  });
});
