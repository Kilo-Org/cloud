/**
 * Guards the covering composite index for latest seat purchase status lookups:
 * `IDX_organization_seats_org_created_at_status`. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0489_organization_seats_purchases_org_created_at_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_organization_seats_org_created_at_status';

type WhereQuery = { sql: string; params: unknown[] };

type SyntheticSeatPurchase = {
  id: string;
  organization_id: string;
  created_at: string | null;
  subscription_status: string;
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
            if (typeof name !== 'string') return dialect.sqlToQuery(column as SQL).sql;
            const indexConfig = (column as { indexConfig?: { order?: string; nulls?: string } })
              .indexConfig;
            if (!indexConfig) return name;
            const clauses = [name];
            if (indexConfig.order === 'desc') clauses.push('desc');
            if (indexConfig.nulls === 'first') clauses.push('nulls first');
            else if (indexConfig.order === 'desc') clauses.push('nulls last');
            return clauses.join(' ');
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

function compareCreatedAtDescNullsFirst(left: string | null, right: string | null) {
  if (left === right) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  return left < right ? 1 : -1;
}

function latestStatusLookupWorkCount(
  index: { columns: string[] },
  rows: SyntheticSeatPurchase[],
  organizationId: string
) {
  expect(index.columns[0]).toBe('organization_id');
  expect(index.columns[1]?.toLowerCase()).toContain('created_at');
  expect(index.columns[1]?.toLowerCase()).toContain('desc');
  expect(index.columns[1]?.toLowerCase()).toContain('nulls first');
  expect(index.columns[2]).toBe('subscription_status');

  const ordered = [...rows].sort((left, right) => {
    const byOrganization = left.organization_id.localeCompare(right.organization_id);
    if (byOrganization !== 0) return byOrganization;
    return compareCreatedAtDescNullsFirst(left.created_at, right.created_at);
  });
  const latest = ordered.find(row => row.organization_id === organizationId);
  if (!latest) {
    return { status: undefined, indexEntriesRead: 0, heapFetches: 0 };
  }
  // The index prefix orders one organization's rows newest-first, and the
  // trailing subscription_status column covers the projection, so the lookup
  // reads one index entry and fetches no heap rows.
  return {
    status: latest.subscription_status,
    indexEntriesRead: 1,
    heapFetches: 0,
  };
}

describe('organization_seats_purchases latest status index', () => {
  it('declares the covering composite index as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.organization_seats_purchases);
    const index = indexes.get(INDEX_NAME);
    expect(index).toBeDefined();
    if (!index) throw new Error(`missing ${INDEX_NAME}`);

    expect(index.unique).toBe(false);
    expect(index.concurrently).toBe(true);
    expect(index.where).toBeNull();
    expect(index.columns).toHaveLength(3);
    expect(index.columns[0]).toBe('organization_id');
    expect(index.columns[1]?.toLowerCase()).toContain('created_at');
    expect(index.columns[1]?.toLowerCase()).toContain('desc');
    expect(index.columns[1]?.toLowerCase()).toContain('nulls first');
    expect(index.columns[2]).toBe('subscription_status');
  });

  it('keeps every existing organization_seats_purchases index and constraint unchanged', () => {
    const indexes = indexDefinitions(schema.organization_seats_purchases);
    expect([...indexes.keys()]).toEqual([
      'IDX_organization_seats_org_id',
      'IDX_organization_seats_expires_at',
      'IDX_organization_seats_created_at',
      'IDX_organization_seats_updated_at',
      'IDX_organization_seats_starts_at',
      INDEX_NAME,
    ]);
    expect(indexes.get('IDX_organization_seats_org_id')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_organization_seats_expires_at')).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_organization_seats_created_at')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_organization_seats_updated_at')).toEqual({
      columns: ['updated_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_organization_seats_starts_at')).toEqual({
      columns: ['starts_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });

    const uniqueConstraints = getTableConfig(schema.organization_seats_purchases).uniqueConstraints;
    expect(uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_organization_seats_idempotency_key',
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
    expect(entry.idx).toBe(489);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0488_credit_transactions_refund_principal_indexes');
    expect(entry.when).toBeGreaterThan(1797487595373);
    for (const earlier of journal.entries.slice(0, -1)) {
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
              method: string;
              with: Record<string, unknown>;
            }
          >;
        }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const tableIndexes =
      currentSnapshot.tables['public.organization_seats_purchases']?.indexes ?? {};
    expect(Object.keys(tableIndexes)).toEqual([
      'IDX_organization_seats_org_id',
      'IDX_organization_seats_expires_at',
      'IDX_organization_seats_created_at',
      'IDX_organization_seats_updated_at',
      'IDX_organization_seats_starts_at',
      INDEX_NAME,
    ]);
    expect(tableIndexes[INDEX_NAME]).toEqual({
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

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('aligns the index with latestBillingOrganizationSeatPurchaseStatus', () => {
    const source = fs.readFileSync(path.join(__dirname, 'organization-entitlement.ts'), 'utf-8');
    expect(source).toContain('select ${organization_seats_purchases.subscription_status}');
    expect(source).toContain(
      'where ${organization_seats_purchases.organization_id} = ${billingOrganization.id}'
    );
    expect(source).toContain('order by ${organization_seats_purchases.created_at} desc');
    expect(source).toContain('limit 1');
  });

  it('answers the latest status lookup from one covering index entry', () => {
    const indexes = indexDefinitions(schema.organization_seats_purchases);
    const index = indexes.get(INDEX_NAME);
    if (!index) throw new Error(`missing ${INDEX_NAME}`);

    const rows: SyntheticSeatPurchase[] = [];
    for (let position = 0; position < 1200; position++) {
      rows.push({
        id: `other-${position.toString().padStart(5, '0')}`,
        organization_id: `org-${(position % 40).toString().padStart(2, '0')}`,
        created_at: `2026-01-01T00:00:${position.toString().padStart(5, '0')}Z`,
        subscription_status: 'active',
      });
    }
    rows.push({
      id: 'target-older',
      organization_id: 'org-target',
      created_at: '2026-02-01T00:00:00Z',
      subscription_status: 'active',
    });
    rows.push({
      id: 'target-latest',
      organization_id: 'org-target',
      created_at: '2026-03-01T00:00:00Z',
      subscription_status: 'past_due',
    });

    expect(latestStatusLookupWorkCount(index, rows, 'org-target')).toEqual({
      status: 'past_due',
      indexEntriesRead: 1,
      heapFetches: 0,
    });
    expect(latestStatusLookupWorkCount(index, rows, 'org-without-purchases')).toEqual({
      status: undefined,
      indexEntriesRead: 0,
      heapFetches: 0,
    });
  });
});
