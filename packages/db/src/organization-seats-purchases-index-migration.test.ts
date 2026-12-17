/**
 * Guards the concurrent covering index for the hot seat-status lookups on
 * `organization_seats_purchases`: `WHERE organization_id = $1 ORDER BY
 * created_at DESC LIMIT 1` selecting `subscription_status`. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0487_organization_seats_purchases_org_created_status_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_organization_seats_org_id_created_at_status';

type WhereQuery = { sql: string; params: unknown[] };
type IndexedColumnShape = {
  name?: string;
  order?: 'asc' | 'desc';
  nulls?: 'first' | 'last';
  indexConfig?: { order?: 'asc' | 'desc'; nulls?: 'first' | 'last' };
};

function findIndexDefinition(table: PgTable, name: string) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const index = config.indexes.find(candidate => candidate.config.name === name);
  if (!index) return null;
  const where = index.config.where;
  return {
    columns: index.config.columns.map(column => {
      const indexed = column as IndexedColumnShape;
      return {
        name: indexed.name,
        order: indexed.indexConfig?.order ?? indexed.order ?? 'asc',
        nulls: indexed.indexConfig?.nulls ?? indexed.nulls ?? 'last',
      };
    }),
    unique: index.config.unique,
    concurrently: index.config.concurrently,
    where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
  };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, relativePath), 'utf-8');
}

describe('organization_seats_purchases seat-status covering index', () => {
  it('declares the covering index as concurrent with DESC NULLS FIRST ordering', () => {
    expect(findIndexDefinition(schema.organization_seats_purchases, INDEX_NAME)).toEqual({
      columns: [
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
        { name: 'subscription_status', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the existing indexes and unique constraint unchanged', () => {
    const config = getTableConfig(schema.organization_seats_purchases);
    expect(config.indexes.map(index => index.config.name)).toEqual([
      'IDX_organization_seats_org_id',
      'IDX_organization_seats_expires_at',
      'IDX_organization_seats_created_at',
      'IDX_organization_seats_updated_at',
      'IDX_organization_seats_starts_at',
      INDEX_NAME,
    ]);
    expect(config.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_organization_seats_idempotency_key',
    ]);
  });

  it('links the new snapshot to the previous snapshot and records the index', () => {
    const metaDir = path.join(__dirname, 'migrations', 'meta');
    const journal = JSON.parse(fs.readFileSync(path.join(metaDir, '_journal.json'), 'utf-8')) as {
      entries: { idx: number; when: number; tag: string }[];
    };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(487);
    const previous = journal.entries.find(candidate => candidate.idx === 486);
    if (!previous || !entry) throw new Error('journal entry missing');
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(metaDir, '0486_snapshot.json'), 'utf-8')
    ) as { id: string };
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(metaDir, '0487_snapshot.json'), 'utf-8')
    ) as {
      id: string;
      prevId: string;
      tables: Record<
        string,
        {
          indexes: Record<
            string,
            {
              name: string;
              columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
              isUnique: boolean;
              concurrently: boolean;
            }
          >;
        }
      >;
    };
    expect(snapshot.prevId).toBe(previousSnapshot.id);
    expect(snapshot.tables['public.organization_seats_purchases']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
        { expression: 'subscription_status', isExpression: false, asc: true, nulls: 'last' },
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

  it('breaks out a retry-safe concurrent index build with no blocking DDL', () => {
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

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('matches the latest seat-status query predicates', () => {
    const entitlement = readSource('organization-entitlement.ts');
    expect(entitlement).toContain('select ${organization_seats_purchases.subscription_status}');
    expect(entitlement).toContain(
      'where ${organization_seats_purchases.organization_id} = ${billingOrganization.id}'
    );
    expect(entitlement).toContain('order by ${organization_seats_purchases.created_at} desc');

    const seatPurchases = readSource(
      '../../web-shared/src/lib/organizations/organization-seat-purchases.ts'
    );
    expect(seatPurchases).toContain(
      'eq(organization_seats_purchases.organization_id, organizationId)'
    );
    expect(seatPurchases).toContain('orderBy(desc(organization_seats_purchases.created_at))');
    expect(seatPurchases).toContain('.limit(1)');
  });
});
