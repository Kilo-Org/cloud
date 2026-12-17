/**
 * Guards the concurrent covering composite index added to
 * `organization_seats_purchases` for correlated latest-purchase lookups
 * (`WHERE organization_id = ? ORDER BY created_at DESC LIMIT 1`). Like
 * `migration-journal.test.ts`, this reads the schema and generated files only,
 * so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0485_organization_seats_purchases_org_created_at_status_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_organization_seats_org_created_at_status';

type WhereQuery = { sql: string; params: unknown[] };

type IndexedColumnConfig = { order?: 'asc' | 'desc'; nulls?: 'first' | 'last' };

function indexDefinitions() {
  const config = getTableConfig(schema.organization_seats_purchases);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const indexed = column as { name: string; indexConfig?: IndexedColumnConfig };
            return {
              name: indexed.name,
              order: indexed.indexConfig?.order ?? 'asc',
              nulls: indexed.indexConfig?.nulls ?? 'last',
            };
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

function readEntitlementSubquery(): string {
  const source = fs.readFileSync(path.join(__dirname, 'organization-entitlement.ts'), 'utf-8');
  const start = source.indexOf('export function latestBillingOrganizationSeatPurchaseStatus()');
  if (start === -1) {
    throw new Error('latestBillingOrganizationSeatPurchaseStatus() is missing');
  }
  const end = source.indexOf('\n}', start);
  if (end === -1) {
    throw new Error('latestBillingOrganizationSeatPurchaseStatus() body is unterminated');
  }
  return source.slice(start, end);
}

describe('organization_seats_purchases covering index migration', () => {
  it('declares the covering composite index as concurrent with DESC NULLS FIRST', () => {
    const indexes = indexDefinitions();
    const covering = indexes.get(INDEX_NAME);

    expect(covering?.columns).toEqual([
      { name: 'organization_id', order: 'asc', nulls: 'last' },
      { name: 'created_at', order: 'desc', nulls: 'first' },
      { name: 'subscription_status', order: 'asc', nulls: 'last' },
    ]);
    expect(covering?.unique).toBe(false);
    expect(covering?.concurrently).toBe(true);
    expect(covering?.where).toBeNull();
  });

  it('keeps the existing indexes and unique constraint unchanged', () => {
    const indexes = indexDefinitions();
    const columns = (name: string) => indexes.get(name)?.columns.map(column => column.name);

    expect(columns('IDX_organization_seats_org_id')).toEqual(['organization_id']);
    expect(columns('IDX_organization_seats_expires_at')).toEqual(['expires_at']);
    expect(columns('IDX_organization_seats_created_at')).toEqual(['created_at']);
    expect(columns('IDX_organization_seats_updated_at')).toEqual(['updated_at']);
    expect(columns('IDX_organization_seats_starts_at')).toEqual(['starts_at']);

    const uniqueConstraints = getTableConfig(schema.organization_seats_purchases)
      .uniqueConstraints.map(constraint => ({
        name: constraint.getName(),
        columns: constraint.columns.map(column => column.name),
      }));
    expect(uniqueConstraints).toEqual([
      {
        name: 'UQ_organization_seats_idempotency_key',
        columns: ['idempotency_key'],
      },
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
    expect(latest.tag).toBe(MIGRATION_TAG);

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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "organization_seats_purchases" USING btree ("organization_id","created_at" DESC NULLS FIRST,"subscription_status");`,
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

  it('aligns with the latest-purchase entitlement subquery', () => {
    const subquery = readEntitlementSubquery();

    expect(subquery).toContain('select ${organization_seats_purchases.subscription_status}');
    expect(subquery).toContain('from ${organization_seats_purchases}');
    expect(subquery).toContain(
      'where ${organization_seats_purchases.organization_id} = ${billingOrganization.id}'
    );
    expect(subquery).toContain('order by ${organization_seats_purchases.created_at} desc');
    expect(subquery).toContain('limit 1');
  });
});
