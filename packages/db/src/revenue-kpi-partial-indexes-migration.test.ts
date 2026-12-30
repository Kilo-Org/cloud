/**
 * Guards the two concurrent partial B-tree indexes backing the revenue KPI
 * queries:
 * - `IDX_credit_transactions_user_free_created_category` on
 *   `(kilo_user_id, created_at, credit_category)` for free credit grants.
 * - `IDX_stripe_service_fee_assessments_settled_at` on `(settled_at)` for
 *   settled service fee assessments.
 * Reads generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0659_revenue_kpi_partial_indexes';
const PREVIOUS_TAG = '0658_cli_sessions_v2_worktree_pr_refresh_index';
const FREE_INDEX = 'IDX_credit_transactions_user_free_created_category';
const SETTLED_INDEX = 'IDX_stripe_service_fee_assessments_settled_at';
const FREE_PREDICATE = '"credit_transactions"."is_free" = true';
const SETTLED_PREDICATE = '"stripe_service_fee_assessments"."settled_at" is not null';

describe('revenue KPI partial indexes migration', () => {
  it('appends after 0658 with a linked snapshot', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.tag === PREVIOUS_TAG);
    expect(entry).toBeDefined();
    expect(previous).toBeDefined();
    if (!entry || !previous) throw new Error('missing journal entry');
    expect(entry.idx).toBe(previous.idx + 1);
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.credit_transactions']?.indexes[FREE_INDEX]).toBeDefined();
    expect(
      currentSnapshot.tables['public.stripe_service_fee_assessments']?.indexes[SETTLED_INDEX]
    ).toBeDefined();
  });

  it('declares concurrent partial btree indexes on the schema', () => {
    const creditIndexes = declaredIndexDefinitions(schema.credit_transactions);
    expect(creditIndexes.get(FREE_INDEX)).toEqual({
      columns: ['kilo_user_id', 'created_at', 'credit_category'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: FREE_PREDICATE, params: [] },
    });

    const feeIndexes = declaredIndexDefinitions(schema.stripe_service_fee_assessments);
    expect(feeIndexes.get(SETTLED_INDEX)).toEqual({
      columns: ['settled_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: SETTLED_PREDICATE, params: [] },
    });
  });

  it('rebuilds both indexes retry-safely with concurrent DDL', () => {
    const statements = readMigrationSql(MIGRATION_TAG)
      .split('--> statement-breakpoint')
      .map(statement => statement.trim());

    expect(statements).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${FREE_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${FREE_INDEX}" ON "credit_transactions" USING btree ("kilo_user_id","created_at","credit_category") WHERE "credit_transactions"."is_free" = true;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${SETTLED_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${SETTLED_INDEX}" ON "stripe_service_fee_assessments" USING btree ("settled_at") WHERE "stripe_service_fee_assessments"."settled_at" is not null;`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);
  });
});
