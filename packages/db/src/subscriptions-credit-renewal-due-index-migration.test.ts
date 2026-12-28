/**
 * Guards the concurrent partial composite index for credit-renewal discovery
 * pagination: `IDX_kiloclaw_subscriptions_credit_renewal_due` on
 * `kiloclaw_subscriptions ("credit_renewal_at", "id")` with the eligibility
 * predicate used by `fetchCreditRenewalRowsForDiscovery`. Like
 * `migration-journal.test.ts` this reads generated files and schema definitions
 * only, so it runs without a database.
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

const MIGRATION_TAG = '0603_subscriptions_credit_renewal_due_index';
const TABLE_NAME = 'kiloclaw_subscriptions';
const INDEX_NAME = 'IDX_kiloclaw_subscriptions_credit_renewal_due';
const INDEX_WHERE = `"kiloclaw_subscriptions"."payment_source" = 'credits' AND "kiloclaw_subscriptions"."stripe_subscription_id" IS NULL AND "kiloclaw_subscriptions"."transferred_to_subscription_id" IS NULL AND "kiloclaw_subscriptions"."status" IN ('active', 'past_due') AND "kiloclaw_subscriptions"."credit_renewal_at" IS NOT NULL`;
const PREVIOUS_TAG = '0602_admin_action_audit_logs_filter_indexes';
const PREVIOUS_WHEN = 1798439629000;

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

type SubscriptionRow = {
  id: string;
  payment_source: 'stripe' | 'credits' | null;
  stripe_subscription_id: string | null;
  transferred_to_subscription_id: string | null;
  status: 'trialing' | 'active' | 'past_due' | 'canceled' | 'unpaid';
  credit_renewal_at: string | null;
};

type DiscoveryCursor = { renewalBoundary: string; subscriptionId: string };

type DiscoveryPageWork = {
  usesIndex: boolean;
  scannedRows: number;
  sortedRows: number;
  page: SubscriptionRow[];
};

function matchesIndexPredicate(whereSql: string | null, row: SubscriptionRow): boolean {
  if (!whereSql) return true;
  if (whereSql === INDEX_WHERE) {
    return (
      row.payment_source === 'credits' &&
      row.stripe_subscription_id === null &&
      row.transferred_to_subscription_id === null &&
      (row.status === 'active' || row.status === 'past_due') &&
      row.credit_renewal_at !== null
    );
  }
  throw new Error(`Unsupported index predicate: ${whereSql}`);
}

function isDue(row: SubscriptionRow, nowIso: string): boolean {
  return row.credit_renewal_at !== null && row.credit_renewal_at <= nowIso;
}

function isAfterCursor(row: SubscriptionRow, cursor: DiscoveryCursor | undefined): boolean {
  if (!cursor) return true;
  if (row.credit_renewal_at === null) return false;
  if (row.credit_renewal_at > cursor.renewalBoundary) return true;
  return row.credit_renewal_at === cursor.renewalBoundary && row.id > cursor.subscriptionId;
}

function compareRows(left: SubscriptionRow, right: SubscriptionRow): number {
  const boundary = (left.credit_renewal_at ?? '').localeCompare(right.credit_renewal_at ?? '');
  if (boundary !== 0) return boundary;
  return left.id.localeCompare(right.id);
}

/**
 * Deterministic structural work model for `fetchCreditRenewalRowsForDiscovery`:
 * filter eligible credit subscriptions due at `nowIso`, apply the keyset cursor
 * `(credit_renewal_at, id) > (boundary, id)`, order by
 * `credit_renewal_at ASC, id ASC`, and limit the page. Without the matching
 * partial composite index PostgreSQL scans the table (or a non-covering status
 * index) and sorts the eligible rows on every page. With the index PostgreSQL
 * seeks directly to the cursor position and reads only the requested page.
 */
function discoveryPageWork(
  indexes: Map<string, DeclaredIndex>,
  rows: SubscriptionRow[],
  nowIso: string,
  cursor: DiscoveryCursor | undefined,
  limit: number
): DiscoveryPageWork {
  const index = indexes.get(INDEX_NAME);
  const usesIndex =
    index?.concurrently === true &&
    index.unique === false &&
    index.where?.sql === INDEX_WHERE &&
    index.columns.length === 2 &&
    index.columns[0]?.name === 'credit_renewal_at' &&
    index.columns[0]?.order === 'asc' &&
    index.columns[0]?.nulls === 'last' &&
    index.columns[1]?.name === 'id' &&
    index.columns[1]?.order === 'asc' &&
    index.columns[1]?.nulls === 'last';

  if (usesIndex) {
    const matchingRows = rows
      .filter(row => matchesIndexPredicate(index?.where?.sql ?? null, row))
      .filter(row => isDue(row, nowIso))
      .filter(row => isAfterCursor(row, cursor))
      .sort(compareRows);
    const page = matchingRows.slice(0, limit);
    return {
      usesIndex: true,
      scannedRows: page.length,
      sortedRows: 0,
      page,
    };
  }

  const eligibleRows = rows
    .filter(
      row =>
        row.payment_source === 'credits' &&
        row.stripe_subscription_id === null &&
        row.transferred_to_subscription_id === null &&
        (row.status === 'active' || row.status === 'past_due')
    )
    .filter(row => isDue(row, nowIso))
    .filter(row => isAfterCursor(row, cursor))
    .sort(compareRows);
  const page = eligibleRows.slice(0, limit);
  return {
    usesIndex: false,
    scannedRows: rows.length,
    sortedRows: eligibleRows.length,
    page,
  };
}

function buildSubscriptionRows(): SubscriptionRow[] {
  const rows: SubscriptionRow[] = [];
  for (let index = 0; index < 120; index++) {
    rows.push({
      id: `due-${String(index).padStart(4, '0')}`,
      payment_source: 'credits',
      stripe_subscription_id: null,
      transferred_to_subscription_id: null,
      status: index % 3 === 0 ? 'past_due' : 'active',
      credit_renewal_at: `2026-01-${String((index % 28) + 1).padStart(2, '0')}T${String(index % 24).padStart(2, '0')}:00:00.000Z`,
    });
  }
  for (let index = 0; index < 400; index++) {
    rows.push({
      id: `stripe-${String(index).padStart(4, '0')}`,
      payment_source: 'stripe',
      stripe_subscription_id: `sub_${index}`,
      transferred_to_subscription_id: null,
      status: 'active',
      credit_renewal_at: `2025-12-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
    });
  }
  for (let index = 0; index < 200; index++) {
    rows.push({
      id: `transferred-${String(index).padStart(4, '0')}`,
      payment_source: 'credits',
      stripe_subscription_id: null,
      transferred_to_subscription_id: `due-${String(index % 120).padStart(4, '0')}`,
      status: 'active',
      credit_renewal_at: '2025-12-10T00:00:00.000Z',
    });
  }
  for (let index = 0; index < 200; index++) {
    rows.push({
      id: `inactive-${String(index).padStart(4, '0')}`,
      payment_source: 'credits',
      stripe_subscription_id: null,
      transferred_to_subscription_id: null,
      status: index % 2 === 0 ? 'canceled' : 'trialing',
      credit_renewal_at: '2025-12-11T00:00:00.000Z',
    });
  }
  for (let index = 0; index < 200; index++) {
    rows.push({
      id: `missing-boundary-${String(index).padStart(4, '0')}`,
      payment_source: 'credits',
      stripe_subscription_id: null,
      transferred_to_subscription_id: null,
      status: 'active',
      credit_renewal_at: null,
    });
  }
  for (let index = 0; index < 200; index++) {
    rows.push({
      id: `future-${String(index).padStart(4, '0')}`,
      payment_source: 'credits',
      stripe_subscription_id: null,
      transferred_to_subscription_id: null,
      status: 'active',
      credit_renewal_at: `2027-01-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
    });
  }
  return rows;
}

describe('kiloclaw_subscriptions credit renewal due partial index', () => {
  it('declares the concurrent partial composite index in the schema', () => {
    const indexes = indexDefinitions(schema.kiloclaw_subscriptions);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'credit_renewal_at', order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_WHERE, params: [] },
    });
  });

  it('keeps every existing kiloclaw_subscriptions index intact', () => {
    const indexes = indexDefinitions(schema.kiloclaw_subscriptions);
    expect([...indexes.keys()]).toEqual([
      'IDX_kiloclaw_subscriptions_status',
      'IDX_kiloclaw_subscriptions_user_id',
      'IDX_kiloclaw_subscriptions_user_status',
      'IDX_kiloclaw_subscriptions_price_version',
      'IDX_kiloclaw_subscriptions_transferred_to',
      'IDX_kiloclaw_subscriptions_stripe_schedule_id',
      'IDX_kiloclaw_subscriptions_auto_resume_retry_after',
      'UQ_kiloclaw_subscriptions_instance',
      'UQ_kiloclaw_subscriptions_transferred_to',
      'IDX_kiloclaw_subscriptions_earlybird_origin',
      INDEX_NAME,
    ]);
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(603);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<{
      id: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    }>(previous.idx);
    expect(previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toBeUndefined();
    const currentSnapshot = readSnapshot<{
      prevId: string;
      tables: Record<
        string,
        {
          indexes: Record<
            string,
            {
              name: string;
              columns: {
                expression: string;
                isExpression: boolean;
                asc: boolean;
                nulls: string;
              }[];
              isUnique: boolean;
              where: string;
              concurrently: boolean;
              method: string;
              with: Record<string, unknown>;
            }
          >;
        }
      >;
    }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'credit_renewal_at', isExpression: false, asc: true, nulls: 'last' },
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("credit_renewal_at","id") WHERE ${INDEX_WHERE};`,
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

  it('pages due credit renewals with index seeks and no sorts', () => {
    const indexes = indexDefinitions(schema.kiloclaw_subscriptions);
    const rows = buildSubscriptionRows();
    const nowIso = '2026-02-01T00:00:00.000Z';
    const pageLimit = 20;

    let cursor: DiscoveryCursor | undefined;
    let indexedScannedRows = 0;
    let indexedSortedRows = 0;
    let unindexedScannedRows = 0;
    let unindexedSortedRows = 0;
    let indexedPageCount = 0;
    let unindexedPageCount = 0;
    const indexedPages: string[][] = [];
    const unindexedPages: string[][] = [];

    for (let pageIndex = 0; pageIndex < 6; pageIndex++) {
      const indexed = discoveryPageWork(indexes, rows, nowIso, cursor, pageLimit);
      const unindexed = discoveryPageWork(new Map(), rows, nowIso, cursor, pageLimit);
      expect(indexed.usesIndex).toBe(true);
      expect(unindexed.usesIndex).toBe(false);
      expect(indexed.page.map(row => row.id)).toEqual(unindexed.page.map(row => row.id));

      indexedScannedRows += indexed.scannedRows;
      indexedSortedRows += indexed.sortedRows;
      unindexedScannedRows += unindexed.scannedRows;
      unindexedSortedRows += unindexed.sortedRows;
      indexedPages.push(indexed.page.map(row => row.id));
      unindexedPages.push(unindexed.page.map(row => row.id));
      indexedPageCount++;
      unindexedPageCount++;
      expect(indexed.page.length).toBe(pageLimit);
      expect(unindexed.page.length).toBe(pageLimit);

      const last = indexed.page.at(-1);
      if (!last?.credit_renewal_at) throw new Error('missing page boundary');
      cursor = { renewalBoundary: last.credit_renewal_at, subscriptionId: last.id };
    }

    expect(indexedPages).toEqual(unindexedPages);
    expect(indexedPageCount).toBe(6);
    expect(unindexedPageCount).toBe(6);
    expect(indexedSortedRows).toBe(0);
    expect(unindexedSortedRows).toBeGreaterThan(0);
    expect(indexedScannedRows).toBe(pageLimit * 6);
    expect(unindexedScannedRows).toBe(rows.length * 6);
    expect(indexedScannedRows * 10).toBeLessThan(unindexedScannedRows);
    expect(unindexedScannedRows).toBeGreaterThan(indexedScannedRows);
  });
});
