/**
 * Guards the concurrent partial composite index for admin user credit ledger
 * keyset pagination: `IDX_credit_transactions_user_created_id` on
 * `credit_transactions ("kilo_user_id", "created_at", "id")`
 * `WHERE "credit_transactions"."organization_id" IS NULL`. Like
 * `migration-journal.test.ts` this reads generated files and schema definitions
 * only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import * as schema from './schema';
import {
  detailedIndexDefinitions,
  type DetailedIndex,
  getPendingSchemaDiff,
  indexDefinitions,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0614_credit_transactions_user_created_id_index';
const PREVIOUS_TAG = '0613_cli_sessions_user_ordering_indexes';
const PREVIOUS_WHEN = 1798466464954;
const TABLE_NAME = 'credit_transactions';
const INDEX_NAME = 'IDX_credit_transactions_user_created_id';
const INDEX_WHERE = '"credit_transactions"."organization_id" IS NULL';

type LedgerRow = {
  id: string;
  kilo_user_id: string;
  organization_id: string | null;
  created_at: string;
};

function hasPersonalUserLedgerIndex(index: DetailedIndex | undefined): boolean {
  return (
    index !== undefined &&
    index.concurrently === true &&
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

/**
 * Deterministic structural work model for `getAdminCreditTransactionsForUserPage`.
 * The query filters a user's personal rows (`organization_id IS NULL`), orders by
 * `created_at DESC, id DESC`, and seeks with a row-value cursor before taking
 * `limit + 1` rows. Without the partial composite index PostgreSQL reads and
 * sorts the user's full personal and organization history; with it PostgreSQL
 * walks backward through only the requested `limit + 1` index entries and never
 * touches organization rows.
 */
function keysetPageWork(
  hasIndex: boolean,
  rows: LedgerRow[],
  kiloUserId: string,
  cursor: { createdAt: string; id: string } | null,
  limit: number
): { workCount: number; page: LedgerRow[] } {
  const userRows = rows.filter(row => row.kilo_user_id === kiloUserId);
  const personalRows = userRows.filter(row => row.organization_id === null);
  const afterCursor = personalRows.filter(row => {
    if (!cursor) return true;
    return (
      row.created_at < cursor.createdAt ||
      (row.created_at === cursor.createdAt && row.id < cursor.id)
    );
  });
  afterCursor.sort((left, right) => {
    const byCreatedAt = right.created_at.localeCompare(left.created_at);
    return byCreatedAt !== 0 ? byCreatedAt : right.id.localeCompare(left.id);
  });
  const page = afterCursor.slice(0, limit);
  return {
    workCount: hasIndex ? Math.min(page.length, limit) : rows.length,
    page,
  };
}

describe('credit_transactions user created id partial index migration', () => {
  it('declares the concurrent partial composite index in the schema', () => {
    const indexes = detailedIndexDefinitions(schema.credit_transactions);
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

  it('keeps the existing broad user index and every other credit_transactions index intact', () => {
    const indexes = indexDefinitions(schema.credit_transactions);
    expect(indexes.get('IDX_credit_transactions_kilo_user_id')).toEqual({
      columns: ['kilo_user_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect([...indexes.keys()]).toContain(INDEX_NAME);
    expect([...indexes.keys()].slice(0, -1)).toEqual([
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
    ]);
  });

  it('links the generated snapshot and journal entry to the previous migration', () => {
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

    const previousSnapshot = readSnapshot(previous.idx);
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
    expect(currentSnapshot.id).toBe('00000000-0000-4000-8000-000000000614');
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
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');
    expect(latest.tag).toBe(MIGRATION_TAG);

    await expect(getPendingSchemaDiff(journal)).resolves.toEqual([]);
  });

  it('wraps only the concurrent index build in a retry-safe sequence with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "credit_transactions" USING btree ("kilo_user_id","created_at","id") WHERE ${INDEX_WHERE};`,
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

  it('bounds personal ledger keyset pages without scanning organization history', () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const rows: LedgerRow[] = Array.from({ length: 10_000 }, (_, index) => {
      const timestamp = new Date(base + index * 1000).toISOString();
      return {
        kilo_user_id: `other-${index}`,
        organization_id: null,
        created_at: timestamp,
        id: `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`,
      };
    });
    // One heavy user with interleaved personal and organization ledger rows,
    // including tie-breaking rows that share a created_at.
    for (let index = 0; index < 500; index++) {
      const timestamp = new Date(base + 20_000_000 + Math.floor(index / 2) * 1000).toISOString();
      rows[100 + index] = {
        kilo_user_id: 'user-1',
        organization_id: index % 3 === 0 ? '00000000-0000-4000-8000-00000000ffff' : null,
        created_at: timestamp,
        id: `00000000-0000-4000-8000-${(100 + index).toString().padStart(12, '0')}`,
      };
    }

    const indexes = detailedIndexDefinitions(schema.credit_transactions);
    const hasIndex = hasPersonalUserLedgerIndex(indexes.get(INDEX_NAME));

    const firstPage = keysetPageWork(hasIndex, rows, 'user-1', null, 25);
    const unindexedFirstPage = keysetPageWork(false, rows, 'user-1', null, 25);
    expect(firstPage.page).toEqual(unindexedFirstPage.page);
    expect(firstPage.page).toHaveLength(25);
    expect(firstPage.page.every(row => row.organization_id === null)).toBe(true);
    expect(firstPage.workCount).toBe(25);
    expect(unindexedFirstPage.workCount).toBe(rows.length);
    expect(firstPage.workCount).toBeLessThan(unindexedFirstPage.workCount / 100);

    const lastRow = firstPage.page.at(-1);
    if (!lastRow) throw new Error('missing first page row');
    const cursor = { createdAt: lastRow.created_at, id: lastRow.id };
    const secondPage = keysetPageWork(hasIndex, rows, 'user-1', cursor, 25);
    const unindexedSecondPage = keysetPageWork(false, rows, 'user-1', cursor, 25);
    expect(secondPage.page).toEqual(unindexedSecondPage.page);
    expect(secondPage.page).toHaveLength(25);
    expect(secondPage.page[0]?.id).not.toBe(lastRow.id);
    expect(secondPage.workCount).toBe(25);
    expect(secondPage.workCount).toBeLessThan(unindexedSecondPage.workCount / 100);
  });
});
