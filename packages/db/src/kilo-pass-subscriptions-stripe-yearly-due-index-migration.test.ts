/**
 * Guards the concurrent partial index for the hourly Kilo Pass yearly
 * subscription cron: `IDX_kilo_pass_subscriptions_stripe_yearly_due` on
 * `kilo_pass_subscriptions ("next_yearly_issue_at")` with the eligibility
 * predicate used by `runKiloPassYearlyMonthlyBaseCron`. Like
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

const MIGRATION_TAG = '0629_kilo_pass_subscriptions_stripe_yearly_due_index';
const TABLE_NAME = 'kilo_pass_subscriptions';
const INDEX_NAME = 'IDX_kilo_pass_subscriptions_stripe_yearly_due';
const INDEX_WHERE = `"kilo_pass_subscriptions"."cadence" = 'yearly' AND "kilo_pass_subscriptions"."status" IN ('active', 'paused') AND "kilo_pass_subscriptions"."payment_provider" = 'stripe' AND "kilo_pass_subscriptions"."stripe_subscription_id" IS NOT NULL AND "kilo_pass_subscriptions"."next_yearly_issue_at" IS NOT NULL`;
const PREVIOUS_TAG = '0628_security_findings_owner_status_indexes';
const PREVIOUS_WHEN = 1798481464954;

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
  cadence: 'monthly' | 'yearly';
  status: 'active' | 'paused' | 'canceled' | 'past_due';
  payment_provider: 'stripe' | 'app_store' | 'google_play';
  stripe_subscription_id: string | null;
  next_yearly_issue_at: string | null;
};

type DueQueryWork = {
  usesIndex: boolean;
  scannedRows: number;
  sortedRows: number;
  resultIds: string[];
};

type SnapshotIndex = {
  name: string;
  columns: {
    expression: string;
    isExpression: boolean;
    asc: boolean;
    nulls: string;
  }[];
  isUnique: boolean;
  where?: string;
  concurrently: boolean;
  method: string;
  with: Record<string, unknown>;
};

type Snapshot = {
  id: string;
  prevId: string;
  tables: Record<string, { indexes: Record<string, SnapshotIndex> }>;
};

function matchesIndexPredicate(whereSql: string | null, row: SubscriptionRow): boolean {
  if (!whereSql) return true;
  if (whereSql === INDEX_WHERE) {
    return (
      row.cadence === 'yearly' &&
      (row.status === 'active' || row.status === 'paused') &&
      row.payment_provider === 'stripe' &&
      row.stripe_subscription_id !== null &&
      row.next_yearly_issue_at !== null
    );
  }
  throw new Error(`Unsupported index predicate: ${whereSql}`);
}

function isEligible(row: SubscriptionRow): boolean {
  return (
    row.cadence === 'yearly' &&
    (row.status === 'active' || row.status === 'paused') &&
    row.payment_provider === 'stripe' &&
    row.stripe_subscription_id !== null &&
    row.next_yearly_issue_at !== null
  );
}

function isDue(row: SubscriptionRow, nowIso: string): boolean {
  return row.next_yearly_issue_at !== null && row.next_yearly_issue_at <= nowIso;
}

function compareDueRows(left: SubscriptionRow, right: SubscriptionRow): number {
  const boundary = (right.next_yearly_issue_at ?? '').localeCompare(
    left.next_yearly_issue_at ?? ''
  );
  if (boundary !== 0) return boundary;
  return left.id.localeCompare(right.id);
}

/**
 * Deterministic structural work model for the hourly due-subscription query:
 * filter eligible Stripe yearly subscriptions due at `nowIso` and order by
 * `next_yearly_issue_at DESC`. Without the matching partial index PostgreSQL
 * scans every subscription row and sorts the matching due rows. With the index
 * it walks only the eligible due rows in reverse index order, touching no
 * non-due or excluded rows and performing no sort.
 */
function dueSubscriptionQueryWork(
  indexes: Map<string, DeclaredIndex>,
  rows: SubscriptionRow[],
  nowIso: string
): DueQueryWork {
  const index = indexes.get(INDEX_NAME);
  const usesIndex =
    index?.concurrently === true &&
    index.unique === false &&
    index.where?.sql === INDEX_WHERE &&
    index.where.params.length === 0 &&
    index.columns.length === 1 &&
    index.columns[0]?.name === 'next_yearly_issue_at' &&
    index.columns[0]?.order === 'asc' &&
    index.columns[0]?.nulls === 'last';

  if (usesIndex) {
    const dueRows = rows
      .filter(row => matchesIndexPredicate(index?.where?.sql ?? null, row))
      .filter(row => isDue(row, nowIso))
      .sort(compareDueRows);
    return {
      usesIndex: true,
      scannedRows: dueRows.length,
      sortedRows: 0,
      resultIds: dueRows.map(row => row.id),
    };
  }

  const dueRows = rows.filter(row => isEligible(row) && isDue(row, nowIso)).sort(compareDueRows);
  return {
    usesIndex: false,
    scannedRows: rows.length,
    sortedRows: dueRows.length,
    resultIds: dueRows.map(row => row.id),
  };
}

function buildSubscriptionRows(): SubscriptionRow[] {
  const rows: SubscriptionRow[] = [
    {
      id: 'due-boundary',
      cadence: 'yearly',
      status: 'active',
      payment_provider: 'stripe',
      stripe_subscription_id: 'sub_due_boundary',
      next_yearly_issue_at: '2026-02-01T00:00:00.000Z',
    },
    {
      id: 'due-active',
      cadence: 'yearly',
      status: 'active',
      payment_provider: 'stripe',
      stripe_subscription_id: 'sub_due_active',
      next_yearly_issue_at: '2026-01-20T00:00:00.000Z',
    },
    {
      id: 'due-paused',
      cadence: 'yearly',
      status: 'paused',
      payment_provider: 'stripe',
      stripe_subscription_id: 'sub_due_paused',
      next_yearly_issue_at: '2026-01-15T00:00:00.000Z',
    },
    {
      id: 'excluded-canceled',
      cadence: 'yearly',
      status: 'canceled',
      payment_provider: 'stripe',
      stripe_subscription_id: 'sub_excluded_canceled',
      next_yearly_issue_at: '2026-01-12T00:00:00.000Z',
    },
    {
      id: 'excluded-monthly',
      cadence: 'monthly',
      status: 'active',
      payment_provider: 'stripe',
      stripe_subscription_id: 'sub_excluded_monthly',
      next_yearly_issue_at: '2026-01-11T00:00:00.000Z',
    },
    {
      id: 'excluded-app-store',
      cadence: 'yearly',
      status: 'active',
      payment_provider: 'app_store',
      stripe_subscription_id: null,
      next_yearly_issue_at: '2026-01-10T00:00:00.000Z',
    },
    {
      id: 'excluded-google-play',
      cadence: 'yearly',
      status: 'paused',
      payment_provider: 'google_play',
      stripe_subscription_id: null,
      next_yearly_issue_at: '2026-01-09T00:00:00.000Z',
    },
    {
      id: 'excluded-null-stripe-id',
      cadence: 'yearly',
      status: 'active',
      payment_provider: 'stripe',
      stripe_subscription_id: null,
      next_yearly_issue_at: '2026-01-08T00:00:00.000Z',
    },
    {
      id: 'excluded-null-date',
      cadence: 'yearly',
      status: 'active',
      payment_provider: 'stripe',
      stripe_subscription_id: 'sub_excluded_null_date',
      next_yearly_issue_at: null,
    },
    {
      id: 'excluded-future',
      cadence: 'yearly',
      status: 'active',
      payment_provider: 'stripe',
      stripe_subscription_id: 'sub_excluded_future',
      next_yearly_issue_at: '2026-03-01T00:00:00.000Z',
    },
  ];

  for (let index = 0; index < 200; index++) {
    const suffix = String(index).padStart(4, '0');
    rows.push(
      {
        id: `monthly-${suffix}`,
        cadence: 'monthly',
        status: 'active',
        payment_provider: 'stripe',
        stripe_subscription_id: `sub_monthly_${index}`,
        next_yearly_issue_at: '2026-01-05T00:00:00.000Z',
      },
      {
        id: `canceled-${suffix}`,
        cadence: 'yearly',
        status: 'canceled',
        payment_provider: 'stripe',
        stripe_subscription_id: `sub_canceled_${index}`,
        next_yearly_issue_at: '2026-01-06T00:00:00.000Z',
      },
      {
        id: `app-store-${suffix}`,
        cadence: 'yearly',
        status: 'active',
        payment_provider: 'app_store',
        stripe_subscription_id: null,
        next_yearly_issue_at: '2026-01-07T00:00:00.000Z',
      },
      {
        id: `google-play-${suffix}`,
        cadence: 'yearly',
        status: 'paused',
        payment_provider: 'google_play',
        stripe_subscription_id: null,
        next_yearly_issue_at: '2026-01-08T00:00:00.000Z',
      },
      {
        id: `null-stripe-id-${suffix}`,
        cadence: 'yearly',
        status: 'active',
        payment_provider: 'stripe',
        stripe_subscription_id: null,
        next_yearly_issue_at: '2026-01-09T00:00:00.000Z',
      },
      {
        id: `null-date-${suffix}`,
        cadence: 'yearly',
        status: 'active',
        payment_provider: 'stripe',
        stripe_subscription_id: `sub_null_date_${index}`,
        next_yearly_issue_at: null,
      },
      {
        id: `future-${suffix}`,
        cadence: 'yearly',
        status: 'active',
        payment_provider: 'stripe',
        stripe_subscription_id: `sub_future_${index}`,
        next_yearly_issue_at: '2026-03-01T00:00:00.000Z',
      }
    );
  }

  return rows;
}

describe('kilo_pass_subscriptions stripe yearly due partial index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.kilo_pass_subscriptions);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'next_yearly_issue_at', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_WHERE, params: [] },
    });
  });

  it('keeps every existing kilo_pass_subscriptions index intact', () => {
    const indexes = indexDefinitions(schema.kilo_pass_subscriptions);
    expect([...indexes.keys()]).toEqual([
      'IDX_kilo_pass_subscriptions_kilo_user_id',
      'IDX_kilo_pass_subscriptions_payment_provider',
      'IDX_kilo_pass_subscriptions_status',
      'IDX_kilo_pass_subscriptions_cadence',
      'UQ_kilo_pass_subscriptions_provider_subscription',
      'UQ_kilo_pass_subscriptions_store_purchase_reference',
      INDEX_NAME,
    ]);
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(629);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<Snapshot>(previous.idx);
    expect(previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toBeUndefined();
    const currentSnapshot = readSnapshot<Snapshot>(entry.idx);
    expect(currentSnapshot.id).toBe('00000000-0000-4000-8000-000000000629');
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'next_yearly_issue_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: INDEX_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(Object.keys(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes ?? {})).toEqual([
      ...Object.keys(previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes ?? {}),
      INDEX_NAME,
    ]);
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("next_yearly_issue_at") WHERE ${INDEX_WHERE};`,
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

  it('scans only ordered due rows and handles boundary and excluded rows', () => {
    const indexes = indexDefinitions(schema.kilo_pass_subscriptions);
    const rows = buildSubscriptionRows();
    const nowIso = '2026-02-01T00:00:00.000Z';
    const expectedDueIds = ['due-boundary', 'due-active', 'due-paused'];

    const indexed = dueSubscriptionQueryWork(indexes, rows, nowIso);
    const unindexed = dueSubscriptionQueryWork(new Map<string, DeclaredIndex>(), rows, nowIso);

    expect(indexed.usesIndex).toBe(true);
    expect(unindexed.usesIndex).toBe(false);
    expect(indexed.resultIds).toEqual(expectedDueIds);
    expect(unindexed.resultIds).toEqual(expectedDueIds);
    expect(indexed.scannedRows).toBe(expectedDueIds.length);
    expect(indexed.sortedRows).toBe(0);
    expect(unindexed.scannedRows).toBe(rows.length);
    expect(unindexed.sortedRows).toBe(expectedDueIds.length);

    const indexedWork = indexed.scannedRows + indexed.sortedRows;
    const unindexedWork = unindexed.scannedRows + unindexed.sortedRows;
    expect(unindexedWork).toBeGreaterThan(indexedWork * 100);
    expect(unindexed.scannedRows).toBeGreaterThan(indexed.scannedRows * 100);
  });

  it('includes the nowIso boundary and excludes every ineligible row kind', () => {
    const indexes = indexDefinitions(schema.kilo_pass_subscriptions);
    const nowIso = '2026-02-01T00:00:00.000Z';
    const rows: SubscriptionRow[] = [
      {
        id: 'active-equal',
        cadence: 'yearly',
        status: 'active',
        payment_provider: 'stripe',
        stripe_subscription_id: 'sub_active_equal',
        next_yearly_issue_at: nowIso,
      },
      {
        id: 'paused-due',
        cadence: 'yearly',
        status: 'paused',
        payment_provider: 'stripe',
        stripe_subscription_id: 'sub_paused_due',
        next_yearly_issue_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'canceled-due',
        cadence: 'yearly',
        status: 'canceled',
        payment_provider: 'stripe',
        stripe_subscription_id: 'sub_canceled_due',
        next_yearly_issue_at: '2026-01-02T00:00:00.000Z',
      },
      {
        id: 'monthly-due',
        cadence: 'monthly',
        status: 'active',
        payment_provider: 'stripe',
        stripe_subscription_id: 'sub_monthly_due',
        next_yearly_issue_at: '2026-01-03T00:00:00.000Z',
      },
      {
        id: 'app-store-due',
        cadence: 'yearly',
        status: 'active',
        payment_provider: 'app_store',
        stripe_subscription_id: null,
        next_yearly_issue_at: '2026-01-04T00:00:00.000Z',
      },
      {
        id: 'google-play-due',
        cadence: 'yearly',
        status: 'active',
        payment_provider: 'google_play',
        stripe_subscription_id: null,
        next_yearly_issue_at: '2026-01-05T00:00:00.000Z',
      },
      {
        id: 'missing-stripe-id',
        cadence: 'yearly',
        status: 'active',
        payment_provider: 'stripe',
        stripe_subscription_id: null,
        next_yearly_issue_at: '2026-01-06T00:00:00.000Z',
      },
      {
        id: 'missing-date',
        cadence: 'yearly',
        status: 'active',
        payment_provider: 'stripe',
        stripe_subscription_id: 'sub_missing_date',
        next_yearly_issue_at: null,
      },
      {
        id: 'future-due',
        cadence: 'yearly',
        status: 'active',
        payment_provider: 'stripe',
        stripe_subscription_id: 'sub_future_due',
        next_yearly_issue_at: '2026-02-01T00:00:00.001Z',
      },
    ];

    const expectedDueIds = ['active-equal', 'paused-due'];
    const indexed = dueSubscriptionQueryWork(indexes, rows, nowIso);
    const unindexed = dueSubscriptionQueryWork(new Map<string, DeclaredIndex>(), rows, nowIso);

    expect(indexed.usesIndex).toBe(true);
    expect(indexed.resultIds).toEqual(expectedDueIds);
    expect(unindexed.resultIds).toEqual(expectedDueIds);
    expect(indexed.scannedRows).toBe(expectedDueIds.length);
    expect(indexed.sortedRows).toBe(0);
    expect(unindexed.scannedRows).toBe(rows.length);
    expect(unindexed.sortedRows).toBe(expectedDueIds.length);
  });
});
