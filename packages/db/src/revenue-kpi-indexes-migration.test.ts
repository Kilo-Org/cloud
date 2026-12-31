/**
 * Guards the two concurrent partial indexes added for the revenue KPI query:
 * `IDX_credit_transactions_user_free_created_category` on
 * `credit_transactions` and `IDX_stripe_service_fee_assessments_settled_at` on
 * `stripe_service_fee_assessments`. Like `migration-journal.test.ts` this reads
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0661_revenue_kpi_indexes';
const PREVIOUS_TAG = '0660_organizations_live_sales_demo_per_owner_v2';
const PREVIOUS_ID = '00000000-0000-4000-8000-000000000660';
const SNAPSHOT_ID = '00000000-0000-4000-8000-000000000661';

const USER_FREE_INDEX = 'IDX_credit_transactions_user_free_created_category';
const USER_FREE_PREDICATE = '"credit_transactions"."is_free" = true';
const SETTLED_AT_INDEX = 'IDX_stripe_service_fee_assessments_settled_at';
const SETTLED_AT_PREDICATE = '"stripe_service_fee_assessments"."settled_at" IS NOT NULL';

type IndexSnapshot = {
  name: string;
  columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
  isUnique: boolean;
  where?: string;
  concurrently: boolean;
  method: string;
  with: Record<string, unknown>;
};

describe('revenue KPI concurrent partial indexes migration', () => {
  it('declares both concurrent partial btree indexes', () => {
    const creditTransactionIndexes = declaredIndexDefinitions(schema.credit_transactions);
    expect(creditTransactionIndexes.get(USER_FREE_INDEX)).toEqual({
      columns: ['kilo_user_id', 'created_at', 'credit_category'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: USER_FREE_PREDICATE, params: [] },
    });

    const serviceFeeIndexes = declaredIndexDefinitions(schema.stripe_service_fee_assessments);
    expect(serviceFeeIndexes.get(SETTLED_AT_INDEX)).toEqual({
      columns: ['settled_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: SETTLED_AT_PREDICATE, params: [] },
    });
  });

  it('keeps existing credit_transactions and service fee indexes present', () => {
    const creditTransactionIndexes = declaredIndexDefinitions(schema.credit_transactions);
    expect(creditTransactionIndexes.get('IDX_credit_transactions_category_free_created')).toEqual({
      columns: ['credit_category', 'created_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: USER_FREE_PREDICATE, params: [] },
    });
    expect(creditTransactionIndexes.get('IDX_credit_transactions_category_stats_cover')).toEqual({
      columns: ['credit_category', 'kilo_user_id', 'created_at', 'amount_microdollars'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });

    const serviceFeeIndexes = declaredIndexDefinitions(schema.stripe_service_fee_assessments);
    expect(serviceFeeIndexes.get('IDX_stripe_service_fee_assessments_unsettled_charged')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: '"stripe_service_fee_assessments"."outcome" = \'charged\' AND "stripe_service_fee_assessments"."settled_at" IS NULL AND "stripe_service_fee_assessments"."charged_fee_minor" > 0',
        params: [],
      },
    });
  });

  it('links the snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(661);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<unknown>(previous.idx);
    expect(previousSnapshot.id).toBe(PREVIOUS_ID);
    expect(
      previousSnapshot.tables['public.credit_transactions']?.indexes[USER_FREE_INDEX]
    ).toBeUndefined();
    expect(
      previousSnapshot.tables['public.stripe_service_fee_assessments']?.indexes[SETTLED_AT_INDEX]
    ).toBeUndefined();

    const currentSnapshot = readSnapshot<IndexSnapshot>(entry.idx);
    expect(currentSnapshot.id).toBe(SNAPSHOT_ID);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.credit_transactions']?.indexes[USER_FREE_INDEX]).toEqual({
      name: USER_FREE_INDEX,
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'credit_category', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: USER_FREE_PREDICATE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(
      currentSnapshot.tables['public.stripe_service_fee_assessments']?.indexes[SETTLED_AT_INDEX]
    ).toEqual({
      name: SETTLED_AT_INDEX,
      columns: [{ expression: 'settled_at', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where: SETTLED_AT_PREDICATE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_FREE_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${USER_FREE_INDEX}" ON "credit_transactions" USING btree ("kilo_user_id","created_at","credit_category") WHERE ${USER_FREE_PREDICATE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${SETTLED_AT_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${SETTLED_AT_INDEX}" ON "stripe_service_fee_assessments" USING btree ("settled_at") WHERE ${SETTLED_AT_PREDICATE};`,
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
});
