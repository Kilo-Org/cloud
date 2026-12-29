/**
 * Guards the concurrent partial composite index for campaign redemption
 * pagination: `IDX_credit_transactions_category_free_created` on
 * `credit_transactions ("credit_category", "created_at" DESC NULLS FIRST)`
 * `WHERE "credit_transactions"."is_free" = true`. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import * as schema from './schema';
import {
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0598_credit_transactions_category_free_created_index';
const TABLE_NAME = 'credit_transactions';
const INDEX_NAME = 'IDX_credit_transactions_category_free_created';
const INDEX_WHERE = '"credit_transactions"."is_free" = true';
const PREVIOUS_TAG = '0597_kilocode_users_internal_bots_index';
const PREVIOUS_WHEN = 1798411480912;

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
        concurrently: index.config.concurrently,
        where: where ? dialect.sqlToQuery(where) : null,
      },
    ]);
  }
  return new Map(entries);
}

type RedemptionRow = {
  id: string;
  credit_category: string;
  is_free: boolean;
  created_at: string;
};

type RedemptionPageWork = {
  usesIndex: boolean;
  scannedRows: number;
  sortedRows: number;
};

function matchesIndexPredicate(whereSql: string | null, row: RedemptionRow): boolean {
  if (!whereSql) return true;
  if (whereSql === INDEX_WHERE) return row.is_free === true;
  throw new Error(`Unsupported index predicate: ${whereSql}`);
}

/**
 * Deterministic structural work model for `creditCampaigns.getRedemptions`:
 * filter `credit_category = campaign` and `is_free = true`, order by
 * `created_at DESC`, then paginate. Without the matching partial composite
 * index PostgreSQL scans every transaction in the campaign category (including
 * expiration debits sharing that category), filters `is_free`, and sorts the
 * matches before applying LIMIT/OFFSET. With the index, PostgreSQL walks only
 * matching free rows in `created_at DESC` order.
 */
function redemptionPageWork(
  indexes: Map<string, DeclaredIndex>,
  rows: RedemptionRow[],
  campaignCategory: string,
  limit: number
): RedemptionPageWork {
  const index = indexes.get(INDEX_NAME);
  const usesIndex =
    index?.concurrently === true &&
    index.unique === false &&
    index.where?.sql === INDEX_WHERE &&
    index.columns.length === 2 &&
    index.columns[0]?.name === 'credit_category' &&
    index.columns[0]?.order === 'asc' &&
    index.columns[0]?.nulls === 'last' &&
    index.columns[1]?.name === 'created_at' &&
    index.columns[1]?.order === 'desc' &&
    index.columns[1]?.nulls === 'first';
  const categoryRows = rows.filter(row => row.credit_category === campaignCategory);
  if (usesIndex) {
    const matchingRows = categoryRows
      .filter(row => matchesIndexPredicate(index.where?.sql ?? null, row))
      .sort((left, right) => right.created_at.localeCompare(left.created_at));
    return {
      usesIndex: true,
      scannedRows: matchingRows.length,
      sortedRows: 0,
    };
  }
  const matchingRows = categoryRows
    .filter(row => row.is_free === true)
    .sort((left, right) => right.created_at.localeCompare(left.created_at));
  void limit;
  return {
    usesIndex: false,
    scannedRows: categoryRows.length,
    sortedRows: matchingRows.length,
  };
}

describe('credit_transactions category free created partial index', () => {
  it('declares the concurrent partial composite index in the schema', () => {
    const indexes = indexDefinitions(schema.credit_transactions);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'credit_category', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_WHERE, params: [] },
    });
  });

  it('keeps every existing credit_transactions index intact', () => {
    const indexes = indexDefinitions(schema.credit_transactions);
    expect([...indexes.keys()]).toEqual([
      'IDX_credit_transactions_created_at',
      'IDX_credit_transactions_is_free',
      'IDX_credit_transactions_kilo_user_id',
      'IDX_credit_transactions_credit_category',
      'IDX_credit_transactions_stripe_payment_id',
      'IDX_credit_transactions_original_transaction_id',
      'IDX_credit_transactions_coinbase_credit_block_id',
      'IDX_credit_transactions_organization_id',
      'IDX_credit_transactions_org_visible_created_id',
      'IDX_credit_transactions_source_transaction_id',
      'IDX_credit_transactions_unique_category',
      'IDX_credit_transactions_user_refund_principal',
      'IDX_credit_transactions_org_refund_principal',
      'IDX_credit_transactions_user_kiloclaw_hosting_created',
      'IDX_credit_transactions_org_paid_positive',
      'IDX_credit_transactions_user_positive_expiry',
      'IDX_credit_transactions_org_positive_expiry',
      'IDX_credit_transactions_user_negative_created',
      'IDX_credit_transactions_org_negative_created',
      INDEX_NAME,
      'IDX_credit_transactions_org_created_id_desc',
      'IDX_credit_transactions_user_paid_positive_summary',
      'IDX_credit_transactions_user_personal_created_id',
      'IDX_credit_transactions_user_category',
    ]);
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(598);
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
        { expression: 'credit_category', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      where: INDEX_WHERE,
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
    expect(sql.endsWith('\n')).toBe(true);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("credit_category","created_at" DESC NULLS FIRST) WHERE ${INDEX_WHERE};`,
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

  it('pages campaign redemptions without scanning expiration rows or sorting', () => {
    const rows: RedemptionRow[] = [];
    for (let index = 0; index < 1200; index++) {
      rows.push({
        id: `redemption-${String(index).padStart(5, '0')}`,
        credit_category: 'campaign:summer',
        is_free: true,
        created_at: `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}.${String(index).padStart(3, '0')}Z`,
      });
    }
    for (let index = 0; index < 300; index++) {
      rows.push({
        id: `expiration-${String(index).padStart(5, '0')}`,
        credit_category: 'campaign:summer',
        is_free: false,
        created_at: `2026-02-01T00:00:${String(index % 60).padStart(2, '0')}.${String(index).padStart(3, '0')}Z`,
      });
    }
    for (let index = 0; index < 5000; index++) {
      rows.push({
        id: `other-${String(index).padStart(5, '0')}`,
        credit_category: 'stripe-topup',
        is_free: index % 2 === 0,
        created_at: `2026-03-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
      });
    }

    const indexes = indexDefinitions(schema.credit_transactions);
    const indexed = redemptionPageWork(indexes, rows, 'campaign:summer', 50);
    const unindexed = redemptionPageWork(new Map(), rows, 'campaign:summer', 50);

    expect(rows).toHaveLength(6500);
    expect(indexed).toEqual({ usesIndex: true, scannedRows: 1200, sortedRows: 0 });
    expect(unindexed).toEqual({ usesIndex: false, scannedRows: 1500, sortedRows: 1200 });
    expect(indexed.scannedRows).toBeLessThan(unindexed.scannedRows);
    expect(indexed.sortedRows).toBeLessThan(unindexed.sortedRows);
  });
});
