/**
 * Guards the concurrent lookup indexes for Stripe webhook and customer paths:
 * `kilocode_users.stripe_customer_id`, `organizations.stripe_customer_id`, and
 * `payment_methods.stripe_id`. Like `migration-journal.test.ts` this reads the
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0485_stripe_webhook_lookup_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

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

describe('Stripe webhook lookup indexes', () => {
  it('declares all three lookup indexes as concurrent in the schema', () => {
    const users = findIndexDefinition(
      schema.kilocode_users,
      'IDX_kilocode_users_stripe_customer_id'
    );
    expect(users).toEqual({
      columns: ['stripe_customer_id'],
      unique: false,
      concurrently: true,
      where: null,
    });

    const organizations = findIndexDefinition(
      schema.organizations,
      'IDX_organizations_stripe_customer_id'
    );
    expect(organizations).toEqual({
      columns: ['stripe_customer_id'],
      unique: false,
      concurrently: true,
      where: {
        sql: '"organizations"."stripe_customer_id" IS NOT NULL',
        params: [],
      },
    });

    const paymentMethods = findIndexDefinition(
      schema.payment_methods,
      'IDX_payment_methods_stripe_id'
    );
    expect(paymentMethods).toEqual({
      columns: ['stripe_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the existing indexes and unique constraints unchanged', () => {
    const paymentMethods = getTableConfig(schema.payment_methods);
    expect(paymentMethods.indexes.map(index => index.config.name)).toEqual([
      'IDX_d7d7fb15569674aaadcfbc0428',
      'IDX_e1feb919d0ab8a36381d5d5138',
      'IDX_payment_methods_organization_id',
      'IDX_payment_methods_stripe_id',
    ]);
    expect(paymentMethods.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_29df1b0403df5792c96bbbfdbe6',
    ]);

    const users = getTableConfig(schema.kilocode_users);
    expect(users.indexes.map(index => index.config.name)).toContain(
      'IDX_kilocode_users_lower_google_user_email'
    );
    const organizations = getTableConfig(schema.organizations);
    expect(organizations.indexes.map(index => index.config.name)).toContain(
      'IDX_organizations_live_normalized_sso_domain'
    );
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_stripe_customer_id";',
      'CREATE INDEX CONCURRENTLY "IDX_kilocode_users_stripe_customer_id" ON "kilocode_users" USING btree ("stripe_customer_id");',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_organizations_stripe_customer_id";',
      'CREATE INDEX CONCURRENTLY "IDX_organizations_stripe_customer_id" ON "organizations" USING btree ("stripe_customer_id") WHERE "organizations"."stripe_customer_id" IS NOT NULL;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_payment_methods_stripe_id";',
      'CREATE INDEX CONCURRENTLY "IDX_payment_methods_stripe_id" ON "payment_methods" USING btree ("stripe_id");',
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

  it('covers the Stripe webhook lookup predicates', () => {
    const disputes = readWebSource('stripe/disputes.ts');
    const earlyFraudWarning = readWebSource('stripe/early-fraud-warning.ts');
    const customerOwner = readWebSource('stripe/customer-owner.ts');
    const stripe = readWebSource('stripe/index.ts');

    expect(customerOwner).toContain('eq(kilocode_users.stripe_customer_id, customerId)');
    expect(customerOwner).toContain('eq(organizations.stripe_customer_id, customerId)');
    for (const source of [disputes, earlyFraudWarning]) {
      expect(source).toContain('resolveStripeCustomerOwner({');
    }
    expect(stripe).toContain('eq(kilocode_users.stripe_customer_id, customer)');
    expect(stripe).toContain('eq(payment_methods.stripe_id, paymentMethod.id)');
  });
});
