/**
 * Guards the concurrent covering index for
 * `latestBillingOrganizationSeatPurchaseStatus()`:
 * `IDX_organization_seats_org_created_status` on
 * `organization_seats_purchases (organization_id, created_at DESC NULLS FIRST,
 * subscription_status)`.
 * Like `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0489_organization_seats_purchases_latest_status_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_organization_seats_org_created_status';

type IndexColumn = { name: string; order: string; nulls: string };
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
          where: where ? dialect.sqlToQuery(where) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type SyntheticPurchase = {
  organization_id: string;
  created_at: string;
  subscription_status: string;
};

function planWork(
  index: { columns: IndexColumn[] },
  rows: SyntheticPurchase[],
  organizationId: string
) {
  const [first, second] = index.columns;
  const coversStatus = index.columns.some(column => column.name === 'subscription_status');
  const matchesOrder =
    second?.name === 'created_at' && second.order === 'desc' && second.nulls === 'first';

  if (first?.name === 'organization_id' && matchesOrder && coversStatus) {
    return { indexEntries: 1, heapFetches: 0, sortComparisons: 0, total: 1 };
  }

  const matching = rows.filter(row => row.organization_id === organizationId);
  if (first?.name === 'organization_id') {
    const indexEntries = matching.length;
    const heapFetches = coversStatus ? 0 : indexEntries;
    const sortComparisons = matchesOrder ? 0 : Math.max(0, indexEntries - 1);
    return {
      indexEntries,
      heapFetches,
      sortComparisons,
      total: indexEntries + heapFetches + sortComparisons,
    };
  }

  const indexEntries = rows.length;
  const heapFetches = coversStatus ? 0 : rows.length;
  const sortComparisons = Math.max(0, matching.length - 1);
  return {
    indexEntries,
    heapFetches,
    sortComparisons,
    total: indexEntries + heapFetches + sortComparisons,
  };
}

describe('organization seats purchases latest status index', () => {
  it('declares the concurrent covering index with descending nulls-first created_at', () => {
    const indexes = indexDefinitions(schema.organization_seats_purchases);
    expect(indexes.get(INDEX_NAME)).toEqual({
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

  it('keeps every existing index and unique constraint unchanged', () => {
    const indexes = indexDefinitions(schema.organization_seats_purchases);
    expect([...indexes.keys()]).toEqual([
      'IDX_organization_seats_org_id',
      'IDX_organization_seats_expires_at',
      'IDX_organization_seats_created_at',
      'IDX_organization_seats_updated_at',
      'IDX_organization_seats_starts_at',
      INDEX_NAME,
      'IDX_organization_seats_org_ended_expires_at',
      'IDX_organization_seats_org_sub_active_created_at',
    ]);
    expect(indexes.get('IDX_organization_seats_org_id')).toEqual({
      columns: [{ name: 'organization_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_organization_seats_created_at')).toEqual({
      columns: [{ name: 'created_at', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });

    const tableConfig = getTableConfig(schema.organization_seats_purchases);
    const uniqueConstraints = tableConfig.uniqueConstraints.map(constraint => constraint.name);
    expect(uniqueConstraints).toEqual(['UQ_organization_seats_idempotency_key']);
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
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0488_credit_transactions_refund_principal_indexes');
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
    expect(
      currentSnapshot.tables['public.organization_seats_purchases']?.indexes[INDEX_NAME]
    ).toEqual({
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

  it('reduces latest-status lookup to a single covering index probe', () => {
    const rows: SyntheticPurchase[] = [];
    for (let organization = 0; organization < 8; organization++) {
      for (let purchase = 0; purchase < 100; purchase++) {
        rows.push({
          organization_id: `org-${organization}`,
          created_at: `2026-01-${(purchase + 1).toString().padStart(2, '0')}T00:00:00Z`,
          subscription_status: purchase === 99 ? 'past_due' : 'active',
        });
      }
    }

    const indexes = indexDefinitions(schema.organization_seats_purchases);
    const covering = indexes.get(INDEX_NAME);
    const legacyOrg = indexes.get('IDX_organization_seats_org_id');
    if (!covering || !legacyOrg) throw new Error('missing organization seats index');

    expect(rows).toHaveLength(800);
    expect(planWork(covering, rows, 'org-3')).toEqual({
      indexEntries: 1,
      heapFetches: 0,
      sortComparisons: 0,
      total: 1,
    });
    expect(planWork(legacyOrg, rows, 'org-3')).toEqual({
      indexEntries: 100,
      heapFetches: 100,
      sortComparisons: 99,
      total: 299,
    });

    const withoutCovering = Math.min(
      ...[...indexes.entries()]
        .filter(([name]) => name !== INDEX_NAME)
        .map(([, index]) => planWork(index, rows, 'org-3').total)
    );
    expect(withoutCovering).toBeGreaterThan(planWork(covering, rows, 'org-3').total * 100);
  });
});
