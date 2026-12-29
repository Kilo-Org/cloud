/**
 * Guards the concurrent partial composite index for personal credit
 * transaction history: `IDX_credit_transactions_user_personal_created_id` on
 * `credit_transactions ("kilo_user_id", "created_at", "id")`
 * `WHERE "credit_transactions"."organization_id" IS NULL`. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
  type DeclaredIndex,
} from './__tests__/migration-test-helpers';
import * as schema from './schema';

const MIGRATION_TAG = '0618_credit_transactions_user_personal_created_id_index';
const TABLE_NAME = 'credit_transactions';
const INDEX_NAME = 'IDX_credit_transactions_user_personal_created_id';
const INDEX_WHERE = '"credit_transactions"."organization_id" IS NULL';
const PREVIOUS_TAG = '0617_credit_transactions_ledger_and_paid_summary_indexes';
const PREVIOUS_WHEN = 1798470464954;

type SyntheticCreditTransaction = {
  id: string;
  kilo_user_id: string;
  organization_id: string | null;
  created_at: string;
};

type PersonalHistoryWork = {
  usesIndex: boolean;
  scannedRows: number;
  sortedRows: number;
};

function matchesIndexPredicate(whereSql: string | null, row: SyntheticCreditTransaction) {
  if (!whereSql) return true;
  if (whereSql === INDEX_WHERE) return row.organization_id === null;
  throw new Error(`Unsupported index predicate: ${whereSql}`);
}

/**
 * Deterministic structural work model for
 * `getAdminCreditTransactionsForUserPage`: filter `kilo_user_id = $1` and
 * `organization_id IS NULL`, order by `created_at DESC, id DESC`, then apply
 * the keyset predicate and `LIMIT`. Without the matching partial composite
 * index PostgreSQL scans all of the user's rows (including organization rows)
 * and sorts the personal subset for every page. With the index it walks only
 * personal rows in `(created_at, id)` order.
 */
function personalHistoryPageWork(
  indexes: Map<string, DeclaredIndex>,
  rows: SyntheticCreditTransaction[],
  kiloUserId: string
): PersonalHistoryWork {
  const index = indexes.get(INDEX_NAME);
  const usesIndex =
    index?.concurrently === true &&
    index.unique === false &&
    index.method === 'btree' &&
    index.where?.sql === INDEX_WHERE &&
    index.columns.length === 3 &&
    index.columns[0] === 'kilo_user_id' &&
    index.columns[1] === 'created_at' &&
    index.columns[2] === 'id';

  const userRows = rows.filter(row => row.kilo_user_id === kiloUserId);
  if (usesIndex) {
    const matchingRows = userRows
      .filter(row => matchesIndexPredicate(index.where?.sql ?? null, row))
      .sort((left, right) => {
        const byCreatedAt = right.created_at.localeCompare(left.created_at);
        return byCreatedAt !== 0 ? byCreatedAt : right.id.localeCompare(left.id);
      });
    return {
      usesIndex: true,
      scannedRows: matchingRows.length,
      sortedRows: 0,
    };
  }

  const matchingRows = userRows
    .filter(row => row.organization_id === null)
    .sort((left, right) => {
      const byCreatedAt = right.created_at.localeCompare(left.created_at);
      return byCreatedAt !== 0 ? byCreatedAt : right.id.localeCompare(left.id);
    });
  return {
    usesIndex: false,
    scannedRows: userRows.length,
    sortedRows: matchingRows.length,
  };
}

describe('credit_transactions user personal created id partial index', () => {
  it('declares the concurrent partial composite index in the schema', () => {
    const indexes = declaredIndexDefinitions(schema.credit_transactions);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['kilo_user_id', 'created_at', 'id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: INDEX_WHERE, params: [] },
    });
  });

  it('keeps existing credit_transactions indexes unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.credit_transactions);
    expect(indexes.get('IDX_credit_transactions_kilo_user_id')).toEqual({
      columns: ['kilo_user_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_credit_transactions_user_refund_principal')).toEqual({
      columns: ['kilo_user_id', 'created_at', 'id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: '"credit_transactions"."organization_id" IS NULL AND "credit_transactions"."refund_principal_microdollars" IS NOT NULL',
        params: [],
      },
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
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

  it('pages personal history without scanning organization rows or sorting', () => {
    const rows: SyntheticCreditTransaction[] = [];
    for (let index = 0; index < 120; index++) {
      rows.push({
        id: `personal-${String(index).padStart(5, '0')}`,
        kilo_user_id: 'user-1',
        organization_id: null,
        created_at: `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}.${String(index).padStart(3, '0')}Z`,
      });
    }
    for (let index = 0; index < 1000; index++) {
      rows.push({
        id: `org-${String(index).padStart(5, '0')}`,
        kilo_user_id: 'user-1',
        organization_id: 'org-1',
        created_at: `2026-02-01T00:00:${String(index % 60).padStart(2, '0')}.${String(index).padStart(3, '0')}Z`,
      });
    }
    for (let index = 0; index < 2000; index++) {
      rows.push({
        id: `other-${String(index).padStart(5, '0')}`,
        kilo_user_id: `user-other-${String(index % 5)}`,
        organization_id: null,
        created_at: `2026-03-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
      });
    }

    const indexes = declaredIndexDefinitions(schema.credit_transactions);
    const indexed = personalHistoryPageWork(indexes, rows, 'user-1');
    const unindexed = personalHistoryPageWork(new Map(), rows, 'user-1');

    expect(rows).toHaveLength(3120);
    expect(indexed).toEqual({ usesIndex: true, scannedRows: 120, sortedRows: 0 });
    expect(unindexed).toEqual({ usesIndex: false, scannedRows: 1120, sortedRows: 120 });
    expect(indexed.scannedRows).toBeLessThan(unindexed.scannedRows);
    expect(indexed.sortedRows).toBeLessThan(unindexed.sortedRows);
  });
});
