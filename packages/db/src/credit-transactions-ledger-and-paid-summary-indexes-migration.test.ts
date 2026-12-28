/**
 * Guards the concurrent indexes for organization ledger pagination
 * (`IDX_credit_transactions_org_created_id_desc`) and per-user paid
 * transaction summaries (`IDX_credit_transactions_user_paid_positive_summary`).
 * Like `migration-journal.test.ts` this reads the generated files and schema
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
  type WhereQuery,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0611_credit_transactions_ledger_and_paid_summary_indexes';
const TABLE_NAME = 'credit_transactions';
const PREVIOUS_TAG = '0610_code_indexing_manifest_manifest_agg_index';

const LEDGER_INDEX = 'IDX_credit_transactions_org_created_id_desc';
const LEDGER_INDEX_WHERE = '"credit_transactions"."organization_id" IS NOT NULL';

const SUMMARY_INDEX = 'IDX_credit_transactions_user_paid_positive_summary';
const SUMMARY_INDEX_WHERE =
  '"credit_transactions"."organization_id" IS NULL AND "credit_transactions"."is_free" = false AND "credit_transactions"."amount_microdollars" > 0';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: WhereQuery | null;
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

type LedgerRow = {
  id: string;
  organization_id: string | null;
  kilo_user_id: string;
  created_at: string;
  credit_category: string | null;
};

type LedgerPageWork = {
  usesIndex: boolean;
  indexRowsScanned: number;
  personalRowsScanned: number;
  sortedRows: number;
  ids: string[];
};

/**
 * Deterministic structural work model for `getCreditTransactionsForOrganizationPage`:
 * filter `organization_id = $1` plus a parameterized consumption-category
 * exclusion, order by `(created_at DESC, id DESC)`, and take `limit` rows. The
 * index predicate only checks `organization_id IS NOT NULL`, so it is provable
 * under strict equality regardless of how the category pattern is bound. An
 * ordered index scan walks only that organization's ledger entries in order and
 * can stop at the page limit; personal rows never enter the partial index.
 */
function ledgerPageWork(
  indexes: Map<string, DeclaredIndex>,
  rows: LedgerRow[],
  organizationId: string,
  excludedCategoryPattern: string,
  limit: number
): LedgerPageWork {
  const index = indexes.get(LEDGER_INDEX);
  const where = index?.where;
  const usesIndex =
    index?.concurrently === true &&
    index.unique === false &&
    where?.sql === LEDGER_INDEX_WHERE &&
    where.params.length === 0 &&
    index.columns.length === 3 &&
    index.columns[0]?.name === 'organization_id' &&
    index.columns[0]?.order === 'asc' &&
    index.columns[0]?.nulls === 'last' &&
    index.columns[1]?.name === 'created_at' &&
    index.columns[1]?.order === 'desc' &&
    index.columns[1]?.nulls === 'first' &&
    index.columns[2]?.name === 'id' &&
    index.columns[2]?.order === 'desc' &&
    index.columns[2]?.nulls === 'first';

  const matchesExclusion = (row: LedgerRow) =>
    !(row.credit_category ?? '').startsWith(excludedCategoryPattern.replace(/%$/, ''));
  const compareRows = (left: LedgerRow, right: LedgerRow) => {
    const createdAt = right.created_at.localeCompare(left.created_at);
    if (createdAt !== 0) return createdAt;
    return right.id.localeCompare(left.id);
  };

  if (usesIndex) {
    const indexEntries = rows
      .filter(row => row.organization_id !== null && row.organization_id === organizationId)
      .sort(compareRows);
    const page: LedgerRow[] = [];
    let indexRowsScanned = 0;
    for (const row of indexEntries) {
      indexRowsScanned++;
      if (!matchesExclusion(row)) continue;
      page.push(row);
      if (page.length === limit) break;
    }
    return {
      usesIndex: true,
      indexRowsScanned,
      personalRowsScanned: 0,
      sortedRows: 0,
      ids: page.map(row => row.id),
    };
  }

  const matchingRows = rows
    .filter(row => row.organization_id === organizationId && matchesExclusion(row))
    .sort(compareRows);
  return {
    usesIndex: false,
    indexRowsScanned: rows.filter(row => row.organization_id !== null).length,
    personalRowsScanned: rows.filter(row => row.organization_id === null).length,
    sortedRows: matchingRows.length,
    ids: matchingRows.slice(0, limit).map(row => row.id),
  };
}

type SummaryRow = {
  id: string;
  kilo_user_id: string;
  organization_id: string | null;
  is_free: boolean;
  amount_microdollars: number;
  stripe_payment_id: string | null;
};

type SummaryWork = {
  usesCoveringIndex: boolean;
  heapFetches: number;
  paymentsCount: number;
  paymentsTotalMicrodollars: number;
  indexEntriesScanned: number;
};

const UPGRADE_TOPUP_PREFIX = 'kilo-pass-base-upgrade-topup:';

/**
 * Deterministic structural work model for `summarizeUserPayments`: filter
 * `kilo_user_id = $1 AND is_free = false AND organization_id IS NULL AND
 * amount_microdollars > 0`, anti-join `kilo_pass_issuance_items` on
 * `credit_transactions.id`, exclude upgrade top-ups via `stripe_payment_id`, and
 * aggregate `count(*)` plus `sum(amount_microdollars)`. The partial index
 * covers every referenced column, so PostgreSQL can run an Index Only Scan with
 * zero heap fetches while only paid positive personal rows are indexed.
 */
function userPaidSummaryWork(
  indexes: Map<string, DeclaredIndex>,
  rows: SummaryRow[],
  kiloUserId: string,
  issuedTransactionIds: Set<string>
): SummaryWork {
  const index = indexes.get(SUMMARY_INDEX);
  const where = index?.where;
  const coveredColumns = new Set(index?.columns.map(column => column.name) ?? []);
  const usesCoveringIndex =
    index?.concurrently === true &&
    index.unique === false &&
    where?.sql === SUMMARY_INDEX_WHERE &&
    where.params.length === 0 &&
    index.columns.length === 4 &&
    index.columns[0]?.name === 'kilo_user_id' &&
    index.columns[0]?.order === 'asc' &&
    index.columns[0]?.nulls === 'last' &&
    index.columns[1]?.name === 'id' &&
    index.columns[2]?.name === 'amount_microdollars' &&
    index.columns[3]?.name === 'stripe_payment_id' &&
    ['kilo_user_id', 'id', 'amount_microdollars', 'stripe_payment_id'].every(column =>
      coveredColumns.has(column)
    );

  const matchingRows = rows.filter(
    row =>
      row.kilo_user_id === kiloUserId &&
      row.organization_id === null &&
      row.is_free === false &&
      row.amount_microdollars > 0
  );
  const qualifyingRows = matchingRows.filter(
    row =>
      !issuedTransactionIds.has(row.id) &&
      !(row.stripe_payment_id ?? '').startsWith(UPGRADE_TOPUP_PREFIX)
  );

  return {
    usesCoveringIndex,
    heapFetches: usesCoveringIndex ? 0 : matchingRows.length,
    paymentsCount: qualifyingRows.length,
    paymentsTotalMicrodollars: qualifyingRows.reduce(
      (total, row) => total + row.amount_microdollars,
      0
    ),
    indexEntriesScanned: usesCoveringIndex
      ? matchingRows.length
      : rows.filter(row => row.kilo_user_id === kiloUserId).length,
  };
}

describe('credit_transactions ledger and paid summary indexes', () => {
  it('declares both concurrent indexes in the schema', () => {
    const indexes = indexDefinitions(schema.credit_transactions);
    expect(indexes.get(LEDGER_INDEX)).toEqual({
      columns: [
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
        { name: 'id', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: LEDGER_INDEX_WHERE, params: [] },
    });
    expect(indexes.get(SUMMARY_INDEX)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
        { name: 'amount_microdollars', order: 'asc', nulls: 'last' },
        { name: 'stripe_payment_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: SUMMARY_INDEX_WHERE, params: [] },
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(611);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    expect(entry.when).toBeGreaterThan(previous.when);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<unknown>(previous.idx);
    expect(previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[LEDGER_INDEX]).toBeUndefined();
    expect(previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[SUMMARY_INDEX]).toBeUndefined();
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
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[LEDGER_INDEX]).toEqual({
      name: LEDGER_INDEX,
      columns: [
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
        { expression: 'id', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      where: LEDGER_INDEX_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[SUMMARY_INDEX]).toEqual({
      name: SUMMARY_INDEX,
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'amount_microdollars', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'stripe_payment_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: SUMMARY_INDEX_WHERE,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${LEDGER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${LEDGER_INDEX}" ON "${TABLE_NAME}" USING btree ("organization_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE ${LEDGER_INDEX_WHERE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${SUMMARY_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${SUMMARY_INDEX}" ON "${TABLE_NAME}" USING btree ("kilo_user_id","id","amount_microdollars","stripe_payment_id") WHERE ${SUMMARY_INDEX_WHERE};`,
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

  it('walks ordered organization ledger pages without sorting or reading personal rows', () => {
    const rows: LedgerRow[] = [];
    for (let index = 0; index < 900; index++) {
      rows.push({
        id: `org-visible-${String(index).padStart(5, '0')}`,
        organization_id: 'org-1',
        kilo_user_id: `member-${index % 7}`,
        created_at: `2026-03-01T00:00:${String(index % 60).padStart(2, '0')}.${String(index).padStart(6, '0')}Z`,
        credit_category: index % 3 === 0 ? 'stripe-topup' : 'credit-expiration',
      });
    }
    for (let index = 0; index < 600; index++) {
      rows.push({
        id: `org-consumption-${String(index).padStart(5, '0')}`,
        organization_id: 'org-1',
        kilo_user_id: `member-${index % 7}`,
        created_at: `2026-03-02T00:00:${String(index % 60).padStart(2, '0')}.${String(index).padStart(6, '0')}Z`,
        credit_category: `kpo:consumption:${index % 5}`,
      });
    }
    for (let index = 0; index < 400; index++) {
      rows.push({
        id: `other-org-${String(index).padStart(5, '0')}`,
        organization_id: 'org-2',
        kilo_user_id: `other-member-${index}`,
        created_at: `2026-04-01T00:00:${String(index % 60).padStart(2, '0')}.${String(index).padStart(6, '0')}Z`,
        credit_category: 'stripe-topup',
      });
    }
    for (let index = 0; index < 1500; index++) {
      rows.push({
        id: `personal-${String(index).padStart(5, '0')}`,
        organization_id: null,
        kilo_user_id: 'user-1',
        created_at: `2026-05-01T00:00:${String(index % 60).padStart(2, '0')}.${String(index).padStart(6, '0')}Z`,
        credit_category: 'stripe-topup',
      });
    }

    const indexes = indexDefinitions(schema.credit_transactions);
    const work = ledgerPageWork(indexes, rows, 'org-1', 'kpo:consumption:%', 26);
    const expectedIds = rows
      .filter(
        row =>
          row.organization_id === 'org-1' &&
          !(row.credit_category ?? '').startsWith('kpo:consumption:')
      )
      .sort((left, right) => {
        const createdAt = right.created_at.localeCompare(left.created_at);
        return createdAt !== 0 ? createdAt : right.id.localeCompare(left.id);
      })
      .slice(0, 26)
      .map(row => row.id);

    expect(work.usesIndex).toBe(true);
    expect(work.personalRowsScanned).toBe(0);
    expect(work.sortedRows).toBe(0);
    expect(work.ids).toEqual(expectedIds);
    // The newest rows are consumption rows, so an ordered walk reads through
    // them and stops at the page boundary without sorting the full ledger.
    expect(work.indexRowsScanned).toBeLessThanOrEqual(26 + 600);
    expect(work.indexRowsScanned).toBeGreaterThan(26);
    expect(work.indexRowsScanned).toBeLessThan(1500);
  });

  it('serves per-user paid summaries from covering index entries without heap fetches', () => {
    const rows: SummaryRow[] = [];
    for (let index = 0; index < 800; index++) {
      rows.push({
        id: `paid-${String(index).padStart(5, '0')}`,
        kilo_user_id: 'user-1',
        organization_id: null,
        is_free: false,
        amount_microdollars: 1000,
        stripe_payment_id: `pi_${index}`,
      });
    }
    for (let index = 0; index < 1200; index++) {
      rows.push({
        id: `free-${String(index).padStart(5, '0')}`,
        kilo_user_id: 'user-1',
        organization_id: null,
        is_free: true,
        amount_microdollars: 500,
        stripe_payment_id: null,
      });
    }
    for (let index = 0; index < 700; index++) {
      rows.push({
        id: `debit-${String(index).padStart(5, '0')}`,
        kilo_user_id: 'user-1',
        organization_id: null,
        is_free: false,
        amount_microdollars: -250,
        stripe_payment_id: null,
      });
    }
    for (let index = 0; index < 900; index++) {
      rows.push({
        id: `org-paid-${String(index).padStart(5, '0')}`,
        kilo_user_id: 'user-1',
        organization_id: 'org-1',
        is_free: false,
        amount_microdollars: 2000,
        stripe_payment_id: `org_pi_${index}`,
      });
    }
    rows.push({
      id: 'paid-issuance',
      kilo_user_id: 'user-1',
      organization_id: null,
      is_free: false,
      amount_microdollars: 9999,
      stripe_payment_id: 'pi_issuance',
    });
    rows.push({
      id: 'paid-upgrade-topup',
      kilo_user_id: 'user-1',
      organization_id: null,
      is_free: false,
      amount_microdollars: 8888,
      stripe_payment_id: `${UPGRADE_TOPUP_PREFIX}abc`,
    });
    rows.push({
      id: 'other-user-paid',
      kilo_user_id: 'user-2',
      organization_id: null,
      is_free: false,
      amount_microdollars: 7777,
      stripe_payment_id: 'pi_other',
    });

    const indexes = indexDefinitions(schema.credit_transactions);
    const issued = new Set(['paid-issuance']);
    const work = userPaidSummaryWork(indexes, rows, 'user-1', issued);
    const expectedRowSet = rows.filter(
      row =>
        row.kilo_user_id === 'user-1' &&
        row.organization_id === null &&
        row.is_free === false &&
        row.amount_microdollars > 0 &&
        !issued.has(row.id) &&
        !(row.stripe_payment_id ?? '').startsWith(UPGRADE_TOPUP_PREFIX)
    );

    expect(work.usesCoveringIndex).toBe(true);
    expect(work.heapFetches).toBe(0);
    expect(work.paymentsCount).toBe(800);
    expect(work.paymentsTotalMicrodollars).toBe(800_000);
    expect(work.paymentsCount).toBe(expectedRowSet.length);
    expect(work.indexEntriesScanned).toBe(802);
    expect(work.indexEntriesScanned).toBeLessThan(rows.length / 2);
  });
});
