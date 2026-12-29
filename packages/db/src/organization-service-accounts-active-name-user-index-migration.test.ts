/**
 * Guards the concurrent partial covering index on
 * `organization_service_accounts (organization_id, name, kilo_user_id)` for
 * active, non-deleted service accounts. The internal org-picker query ranks
 * active service accounts per organization by `(name, kilo_user_id)`, so a
 * predicate-matching covering btree index avoids heap fetches for the status
 * filter and per-organization sorts. Like `migration-journal.test.ts` this
 * reads generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
  type DeclaredIndex,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0618_organization_service_accounts_active_name_user_index';
const PREVIOUS_TAG = '0617_credit_transactions_ledger_and_paid_summary_indexes';
const PREVIOUS_WHEN = 1798470464954;
const TABLE_NAME = 'organization_service_accounts';
const INDEX_NAME = 'IDX_organization_service_accounts_org_active_name_user';
const PREDICATE =
  `"${TABLE_NAME}"."status" = 'active' AND ` + `"${TABLE_NAME}"."deleted_at" IS NULL`;

type ServiceAccountRow = {
  organizationId: string;
  name: string;
  kiloUserId: string;
  status: 'active' | 'suspended';
  deletedAt: string | null;
};

/**
 * Deterministic structural work model for the org-picker service-account
 * query: filter active/non-deleted rows, then partition by organization and
 * order by `(name, kilo_user_id)`. A matching covering partial index serves
 * the predicate from the index, returns rows in partition/order sequence, and
 * requires no heap fetch or sort; without it, all rows in the organization are
 * fetched and sorted before ranking.
 */
function orgPickerWork(
  indexes: Map<string, DeclaredIndex>,
  rows: ServiceAccountRow[],
  organizationIds: string[]
): { scanned: number; heapFetched: number; sorted: number; coversQuery: boolean } {
  const index = indexes.get(INDEX_NAME);
  const coversQuery =
    index?.concurrently === true &&
    index.unique === false &&
    index.method === 'btree' &&
    index.columns.join(',') === 'organization_id,name,kilo_user_id' &&
    index.where?.sql === PREDICATE;
  const organizationSet = new Set(organizationIds);
  const matching = rows.filter(
    row =>
      organizationSet.has(row.organizationId) && row.status === 'active' && row.deletedAt === null
  );
  return {
    scanned: coversQuery ? matching.length : rows.length,
    heapFetched: coversQuery ? 0 : rows.length,
    sorted: coversQuery ? 0 : matching.length,
    coversQuery,
  };
}

describe('organization_service_accounts active name user index migration', () => {
  it('declares the concurrent partial covering btree index', () => {
    const indexes = declaredIndexDefinitions(schema.organization_service_accounts);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['organization_id', 'name', 'kilo_user_id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: PREDICATE, params: [] },
    });
  });

  it('keeps existing indexes and unique constraints unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.organization_service_accounts);
    expect(indexes.get('IDX_organization_service_accounts_org_id')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_organization_service_accounts_org_active')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: { sql: `"${TABLE_NAME}"."deleted_at" IS NULL`, params: [] },
    });
    const config = getTableConfig(schema.organization_service_accounts);
    expect(config.uniqueConstraints.map(constraint => constraint.name)).toContain(
      'UQ_organization_service_accounts_kilo_user_id'
    );
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(618);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<unknown>(previous.idx);
    expect(previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toBeUndefined();
    const currentSnapshot = readSnapshot<{
      name: string;
      columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
      isUnique: boolean;
      where: string;
      concurrently: boolean;
      method: string;
      with: Record<string, unknown>;
    }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'name', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: PREDICATE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readMigrationJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    expect(await getPendingSchemaDiff(journal)).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("organization_id","name","kilo_user_id") WHERE ${PREDICATE};`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('serves the active org-picker reads without heap fetches or sorts', () => {
    const rows: ServiceAccountRow[] = Array.from({ length: 2_000 }, (_, index) => ({
      organizationId: `00000000-0000-4000-8000-${String(index % 10).padStart(12, '0')}`,
      name: `service-account-${String(index).padStart(4, '0')}`,
      kiloUserId: `user-${index}`,
      status: index % 5 === 0 ? 'suspended' : 'active',
      deletedAt: index % 7 === 0 ? '2026-01-01T00:00:00.000Z' : null,
    }));
    const organizationIds = Array.from(
      { length: 10 },
      (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
    );
    const indexes = declaredIndexDefinitions(schema.organization_service_accounts);
    const indexed = orgPickerWork(indexes, rows, organizationIds);
    const unindexed = orgPickerWork(new Map(), rows, organizationIds);

    expect(indexed).toEqual({
      scanned: rows.filter(row => row.status === 'active' && row.deletedAt === null).length,
      heapFetched: 0,
      sorted: 0,
      coversQuery: true,
    });
    expect(unindexed).toEqual({
      scanned: rows.length,
      heapFetched: rows.length,
      sorted: rows.filter(row => row.status === 'active' && row.deletedAt === null).length,
      coversQuery: false,
    });
    expect(indexed.heapFetched).toBeLessThan(unindexed.heapFetched);
    expect(indexed.sorted).toBeLessThan(unindexed.sorted);
  });
});
