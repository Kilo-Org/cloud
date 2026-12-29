/**
 * Guards the concurrent partial composite index for personal credit-transaction
 * keyset pagination: `IDX_credit_transactions_user_created_id` on
 * `credit_transactions ("kilo_user_id", "created_at", "id")`
 * `WHERE "credit_transactions"."organization_id" IS NULL`. Like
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

const MIGRATION_TAG = '0614_credit_transactions_user_created_id_index';
const TABLE_NAME = 'credit_transactions';
const INDEX_NAME = 'IDX_credit_transactions_user_created_id';
const INDEX_WHERE = '"credit_transactions"."organization_id" IS NULL';
const PREVIOUS_TAG = '0613_cli_sessions_user_ordering_indexes';
const PREVIOUS_WHEN = 1798466464954;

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

type CreditTransactionRow = {
  id: string;
  kilo_user_id: string;
  organization_id: string | null;
  created_at: string;
};

type PageCursor = { created_at: string; id: string } | null;

type KeysetPageWork = {
  usesIndex: boolean;
  scannedRows: number;
  sortedRows: number;
  page: CreditTransactionRow[];
};

function hasUserCreatedIdIndex(index: DeclaredIndex | undefined): boolean {
  return (
    index?.concurrently === true &&
    index.unique === false &&
    index.where?.sql === INDEX_WHERE &&
    index.columns.length === 3 &&
    index.columns[0]?.name === 'kilo_user_id' &&
    index.columns[0]?.order === 'asc' &&
    index.columns[0]?.nulls === 'last' &&
    index.columns[1]?.name === 'created_at' &&
    index.columns[1]?.order === 'asc' &&
    index.columns[1]?.nulls === 'last' &&
    index.columns[2]?.name === 'id' &&
    index.columns[2]?.order === 'asc' &&
    index.columns[2]?.nulls === 'last'
  );
}

function compareDescending(left: CreditTransactionRow, right: CreditTransactionRow): number {
  const byCreatedAt = right.created_at.localeCompare(left.created_at);
  return byCreatedAt !== 0 ? byCreatedAt : right.id.localeCompare(left.id);
}

function compareAscending(left: CreditTransactionRow, right: CreditTransactionRow): number {
  return -compareDescending(left, right);
}

/**
 * Deterministic structural work model for `getAdminCreditTransactionsForUserPage`:
 * filter `kilo_user_id = user AND organization_id IS NULL`, apply the
 * `(created_at, id) < cursor` row-value predicate, order by
 * `created_at DESC, id DESC`, then limit to `pageSize`. Without the partial
 * composite index PostgreSQL reads every personal and organization row for the
 * user and sorts them before returning the page. With the index it seeks to
 * the cursor in the partial btree and reads backward only `pageSize + 1` rows.
 */
function keysetPageWork(
  indexes: Map<string, DeclaredIndex>,
  rows: CreditTransactionRow[],
  kiloUserId: string,
  cursor: PageCursor,
  pageSize: number
): KeysetPageWork {
  const usesIndex = hasUserCreatedIdIndex(indexes.get(INDEX_NAME));
  const matchesCursor = (row: CreditTransactionRow): boolean => {
    if (cursor === null) return true;
    if (row.created_at < cursor.created_at) return true;
    return row.created_at === cursor.created_at && row.id < cursor.id;
  };

  if (usesIndex) {
    const personal = rows
      .filter(row => row.kilo_user_id === kiloUserId && row.organization_id === null)
      .sort(compareAscending);
    // Binary search for the first row at or above the ascending cursor key;
    // scanning backward from there yields rows strictly below the cursor in
    // descending (created_at, id) order.
    let low = 0;
    let high = personal.length;
    if (cursor !== null) {
      while (low < high) {
        const mid = low + ((high - low) >> 1);
        const row = personal[mid];
        if (row && compareAscending(row, cursor as CreditTransactionRow) < 0) {
          low = mid + 1;
        } else {
          high = mid;
        }
      }
    } else {
      low = personal.length;
    }
    const page: CreditTransactionRow[] = [];
    const scanned = pageSize + 1;
    for (let index = low - 1; index >= 0 && page.length < scanned; index--) {
      const row = personal[index];
      if (row && matchesCursor(row)) page.push(row);
    }
    return {
      usesIndex: true,
      scannedRows: page.length,
      sortedRows: 0,
      page: page.slice(0, pageSize),
    };
  }

  const matching = rows
    .filter(
      row => row.kilo_user_id === kiloUserId && row.organization_id === null && matchesCursor(row)
    )
    .sort(compareDescending);
  return {
    usesIndex: false,
    scannedRows: rows.filter(row => row.kilo_user_id === kiloUserId).length,
    sortedRows: matching.length,
    page: matching.slice(0, pageSize),
  };
}

describe('credit_transactions user created id partial index', () => {
  it('declares the concurrent partial composite index in the schema', () => {
    const indexes = indexDefinitions(schema.credit_transactions);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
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
      INDEX_NAME,
    ]);
    expect(indexes.get('IDX_credit_transactions_kilo_user_id')).toEqual({
      columns: [{ name: 'kilo_user_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(614);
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
        { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("kilo_user_id","created_at","id") WHERE ${INDEX_WHERE};`,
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

  it('bounds personal keyset pages without scanning or sorting organization history', () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const rows: CreditTransactionRow[] = [];
    for (let index = 0; index < 50_000; index++) {
      rows.push({
        id: `org-${String(index).padStart(6, '0')}`,
        kilo_user_id: 'user-1',
        organization_id: 'org-1',
        created_at: new Date(base + index * 1000).toISOString(),
      });
    }
    for (let index = 0; index < 50_000; index++) {
      rows.push({
        id: `personal-${String(index).padStart(6, '0')}`,
        kilo_user_id: 'user-1',
        organization_id: null,
        created_at: new Date(base + index * 1000).toISOString(),
      });
    }
    for (let index = 0; index < 10_000; index++) {
      rows.push({
        id: `other-${String(index).padStart(6, '0')}`,
        kilo_user_id: 'user-2',
        organization_id: null,
        created_at: new Date(base + index * 1000).toISOString(),
      });
    }

    const indexes = indexDefinitions(schema.credit_transactions);
    const cursor = {
      created_at: new Date(base + 40_000 * 1000).toISOString(),
      id: 'personal-040000',
    };
    const indexed = keysetPageWork(indexes, rows, 'user-1', cursor, 25);
    const unindexed = keysetPageWork(new Map(), rows, 'user-1', cursor, 25);

    expect(indexed.usesIndex).toBe(true);
    expect(unindexed.usesIndex).toBe(false);
    expect(indexed.page).toEqual(unindexed.page);
    expect(indexed.page).toHaveLength(25);
    expect(indexed.page[0]?.id).toBe('personal-039999');
    expect(indexed.page[24]?.id).toBe('personal-039975');
    expect(indexed.sortedRows).toBe(0);
    expect(unindexed.sortedRows).toBe(40_000);
    expect(indexed.scannedRows).toBeLessThan(30);
    expect(unindexed.scannedRows).toBe(100_000);
    expect(indexed.scannedRows).toBeLessThan(unindexed.scannedRows / 1000);
  });
});
