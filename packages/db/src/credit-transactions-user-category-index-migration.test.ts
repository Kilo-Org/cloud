/**
 * Guards the concurrent partial composite index for user+category lookups:
 * `IDX_credit_transactions_user_category` on
 * `credit_transactions ("kilo_user_id", "credit_category")`
 * `WHERE "credit_transactions"."credit_category" IS NOT NULL`. Like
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

const MIGRATION_TAG = '0625_credit_transactions_user_category_index';
const TABLE_NAME = 'credit_transactions';
const INDEX_NAME = 'IDX_credit_transactions_user_category';
const INDEX_WHERE = '"credit_transactions"."credit_category" IS NOT NULL';
const PREVIOUS_TAG = '0624_user_github_app_tokens_signing_key_arn_index';
const PREVIOUS_WHEN = 1798477464954;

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

type PromoRow = {
  id: string;
  kilo_user_id: string;
  credit_category: string | null;
  check_category_uniqueness: boolean;
};

type PromoLookupWork = {
  usesIndex: boolean;
  scannedRows: number;
};

function matchesIndexPredicate(whereSql: string | null, row: PromoRow): boolean {
  if (!whereSql) return true;
  if (whereSql === INDEX_WHERE) return row.credit_category !== null;
  throw new Error(`Unsupported index predicate: ${whereSql}`);
}

function columnPrefixMatches(index: DeclaredIndex, columns: string[]): boolean {
  return (
    index.columns.length >= columns.length &&
    columns.every((column, position) => index.columns[position]?.name === column)
  );
}

/**
 * Deterministic structural work model for `hasUserRedeemedPromoCategory`:
 * `SELECT id FROM credit_transactions WHERE kilo_user_id = $1 AND
 * credit_category = $2 LIMIT 1`. Without a matching composite index
 * PostgreSQL scans every transaction for the user (or all rows for the
 * category) and filters. With the partial composite index it probes only rows
 * matching both keys whose category satisfies the index predicate, regardless
 * of `check_category_uniqueness`.
 */
function promoLookupWork(
  indexes: Map<string, DeclaredIndex>,
  rows: PromoRow[],
  userId: string,
  category: string
): PromoLookupWork {
  const index = indexes.get(INDEX_NAME);
  const usesIndex =
    index?.concurrently === true &&
    index.unique === false &&
    index.where?.sql === INDEX_WHERE &&
    columnPrefixMatches(index, ['kilo_user_id', 'credit_category']);
  if (usesIndex) {
    const matchingRows = rows.filter(
      row =>
        matchesIndexPredicate(index.where?.sql ?? null, row) &&
        row.kilo_user_id === userId &&
        row.credit_category === category
    );
    return { usesIndex: true, scannedRows: matchingRows.length };
  }
  const userRows = rows.filter(row => row.kilo_user_id === userId);
  return { usesIndex: false, scannedRows: userRows.length };
}

describe('credit_transactions user category partial index', () => {
  it('declares the concurrent partial composite index in the schema', () => {
    const indexes = indexDefinitions(schema.credit_transactions);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'credit_category', order: 'asc', nulls: 'last' },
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
      'IDX_credit_transactions_category_free_created',
      'IDX_credit_transactions_org_created_id_desc',
      'IDX_credit_transactions_user_paid_positive_summary',
      'IDX_credit_transactions_user_personal_created_id',
      INDEX_NAME,
    ]);
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(625);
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
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'credit_category', isExpression: false, asc: true, nulls: 'last' },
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("kilo_user_id","credit_category") WHERE ${INDEX_WHERE};`,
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

  it('probes user and category directly without scanning the full user ledger', () => {
    const rows: PromoRow[] = [];
    for (let index = 0; index < 1500; index++) {
      rows.push({
        id: `ledger-${String(index).padStart(5, '0')}`,
        kilo_user_id: 'user-1',
        credit_category: index % 3 === 0 ? null : `category-${index % 25}`,
        check_category_uniqueness: false,
      });
    }
    for (let index = 0; index < 500; index++) {
      rows.push({
        id: `promo-${String(index).padStart(5, '0')}`,
        kilo_user_id: index === 250 ? 'user-1' : `user-${index + 2}`,
        credit_category: 'promo:survey',
        check_category_uniqueness: index === 250,
      });
    }

    const indexes = indexDefinitions(schema.credit_transactions);
    const indexed = promoLookupWork(indexes, rows, 'user-1', 'promo:survey');
    const unindexed = promoLookupWork(new Map(), rows, 'user-1', 'promo:survey');

    expect(rows).toHaveLength(2000);
    expect(indexed).toEqual({ usesIndex: true, scannedRows: 1 });
    expect(unindexed).toEqual({ usesIndex: false, scannedRows: 1501 });
    expect(indexed.scannedRows).toBeLessThan(unindexed.scannedRows);

    // Uniqueness-constrained rows are still visible to the query without
    // requiring `check_category_uniqueness = TRUE` in the index predicate.
    const nonUniqueMatch = rows.find(
      row => row.kilo_user_id === 'user-1' && row.credit_category === 'category-1'
    );
    expect(nonUniqueMatch?.check_category_uniqueness).toBe(false);
  });
});
