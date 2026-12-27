/**
 * Guards the sparse concurrent partial index for store refund lookups on
 * `kilo_pass_store_events`:
 * `IDX_kilo_pass_store_events_provider_transaction` on
 * `kilo_pass_store_events (payment_provider, provider_transaction_id)`
 * `WHERE "kilo_pass_store_events"."provider_transaction_id" IS NOT NULL AND "kilo_pass_store_events"."processed_at" IS NOT NULL`.
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0590_kilo_pass_store_events_provider_transaction_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const TABLE_NAME = 'kilo_pass_store_events';
const INDEX_NAME = 'IDX_kilo_pass_store_events_provider_transaction';
const SUBSCRIPTION_INDEX_NAME = 'IDX_kilo_pass_store_events_provider_subscription';
const EXPECTED_WHERE_SQL =
  '"kilo_pass_store_events"."provider_transaction_id" IS NOT NULL AND "kilo_pass_store_events"."processed_at" IS NOT NULL';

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
        concurrently: index.config.concurrently ?? false,
        where: where ? dialect.sqlToQuery(where) : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type StoreEventRow = {
  payment_provider: 'stripe' | 'app_store' | 'google_play';
  provider_transaction_id: string | null;
  provider_subscription_id: string | null;
  processed_at: string | null;
  notification_type: string | null;
};

type RefundLookup = {
  paymentProvider: 'app_store' | 'google_play';
  key: string;
  notificationTypes: readonly string[];
};

const REFUND_TYPES: readonly string[] = ['REFUND', 'REVERSAL'];
const ROWS_PER_PROVIDER = 5_000;
const LOOKUPS_PER_PROVIDER = 200;
const LOOKUP_STRIDE = 23;

function buildRows(): StoreEventRow[] {
  const rows: StoreEventRow[] = [];
  for (const payment_provider of ['app_store', 'google_play'] as const) {
    for (let index = 0; index < ROWS_PER_PROVIDER; index++) {
      const key = `${payment_provider}-key-${index}`;
      const processed = index % 5 !== 0;
      const notificationType =
        index % 7 === 0 ? 'REFUND' : index % 11 === 0 ? 'REVERSAL' : 'DID_RENEW';
      const provider_transaction_id = index % 4 !== 0 ? key : null;
      const provider_subscription_id =
        payment_provider === 'google_play'
          ? index % 3 === 0
            ? key
            : `google_play-other-sub-${index}`
          : index % 3 === 0
            ? key
            : null;
      rows.push({
        payment_provider,
        provider_transaction_id,
        provider_subscription_id,
        processed_at: processed ? '2026-01-01T00:00:00Z' : null,
        notification_type: notificationType,
      });
    }
  }
  return rows;
}

function buildLookups(): RefundLookup[] {
  const lookups: RefundLookup[] = [];
  for (let lookup = 0; lookup < LOOKUPS_PER_PROVIDER; lookup++) {
    const target = lookup * LOOKUP_STRIDE;
    for (const paymentProvider of ['app_store', 'google_play'] as const) {
      lookups.push({
        paymentProvider,
        key: `${paymentProvider}-key-${target}`,
        notificationTypes: REFUND_TYPES,
      });
    }
  }
  return lookups;
}

function matchesPartialIndexPredicate(row: StoreEventRow): boolean {
  return row.provider_transaction_id !== null && row.processed_at !== null;
}

function matchesRefundLookup(row: StoreEventRow, lookup: RefundLookup): boolean {
  return (
    row.payment_provider === lookup.paymentProvider &&
    row.processed_at !== null &&
    row.notification_type !== null &&
    lookup.notificationTypes.includes(row.notification_type) &&
    (row.provider_transaction_id === lookup.key ||
      (lookup.paymentProvider === 'google_play' && row.provider_subscription_id === lookup.key))
  );
}

/**
 * Deterministic structural work model for `storeRefundEventLookup` queries.
 * Without the partial transaction index every lookup scans every event for the
 * provider and heap-filters `processed_at`, notification type, and keys. With
 * it, App Store lookups probe the matching transaction bucket, and Google Play
 * lookups combine the transaction and subscription buckets through a BitmapOr,
 * reading only candidate rows.
 */
function refundLookupWork(
  indexes: Map<string, DeclaredIndex>,
  rows: StoreEventRow[],
  lookups: RefundLookup[]
): { scannedRows: number; matched: number; bitmapOrLookups: number; indexed: boolean } {
  const transactionIndex = indexes.get(INDEX_NAME);
  const transactionIndexUsable =
    transactionIndex !== undefined &&
    transactionIndex.concurrently === true &&
    transactionIndex.unique === false &&
    transactionIndex.where !== null &&
    transactionIndex.where.sql === EXPECTED_WHERE_SQL &&
    transactionIndex.where.params.length === 0 &&
    transactionIndex.columns.length === 2 &&
    transactionIndex.columns[0]?.name === 'payment_provider' &&
    transactionIndex.columns[1]?.name === 'provider_transaction_id';

  if (!transactionIndexUsable) {
    let scannedRows = 0;
    let matched = 0;
    for (const lookup of lookups) {
      for (const row of rows) {
        if (row.payment_provider !== lookup.paymentProvider) continue;
        scannedRows += 1;
        if (matchesRefundLookup(row, lookup)) matched += 1;
      }
    }
    return { scannedRows, matched, bitmapOrLookups: 0, indexed: false };
  }

  const subscriptionIndex = indexes.get(SUBSCRIPTION_INDEX_NAME);
  const subscriptionIndexUsable =
    subscriptionIndex?.columns.length === 2 &&
    subscriptionIndex.columns[0]?.name === 'payment_provider' &&
    subscriptionIndex.columns[1]?.name === 'provider_subscription_id';

  const transactionBuckets = new Map<string, number[]>();
  const subscriptionBuckets = new Map<string, number[]>();
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex];
    if (!row) continue;
    if (matchesPartialIndexPredicate(row)) {
      const bucketKey = `${row.payment_provider}\u0000${row.provider_transaction_id}`;
      const bucket = transactionBuckets.get(bucketKey);
      if (bucket) bucket.push(rowIndex);
      else transactionBuckets.set(bucketKey, [rowIndex]);
    }
    if (subscriptionIndexUsable && row.provider_subscription_id !== null) {
      const bucketKey = `${row.payment_provider}\u0000${row.provider_subscription_id}`;
      const bucket = subscriptionBuckets.get(bucketKey);
      if (bucket) bucket.push(rowIndex);
      else subscriptionBuckets.set(bucketKey, [rowIndex]);
    }
  }

  let scannedRows = rows.length;
  let matched = 0;
  let bitmapOrLookups = 0;
  for (const lookup of lookups) {
    const bucketKey = `${lookup.paymentProvider}\u0000${lookup.key}`;
    const candidates = new Set<number>(transactionBuckets.get(bucketKey) ?? []);
    if (lookup.paymentProvider === 'google_play' && subscriptionIndexUsable) {
      const subscriptionCandidates = subscriptionBuckets.get(bucketKey) ?? [];
      const before = candidates.size;
      for (const candidate of subscriptionCandidates) candidates.add(candidate);
      if (before > 0 && subscriptionCandidates.length > 0) bitmapOrLookups += 1;
    }
    for (const candidate of candidates) {
      const row = rows[candidate];
      if (!row) continue;
      scannedRows += 1;
      if (matchesRefundLookup(row, lookup)) matched += 1;
    }
  }
  return { scannedRows, matched, bitmapOrLookups, indexed: true };
}

describe('kilo_pass_store_events provider transaction index', () => {
  it('declares the concurrent partial index on provider_transaction_id', () => {
    const indexes = indexDefinitions(schema.kilo_pass_store_events);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'payment_provider', order: 'asc', nulls: 'last' },
        { name: 'provider_transaction_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: EXPECTED_WHERE_SQL, params: [] },
    });
  });

  it('keeps existing indexes and payment_provider check constraint unchanged', () => {
    const table = schema.kilo_pass_store_events;
    const indexes = indexDefinitions(table);
    expect([...indexes.keys()]).toEqual([
      'UQ_kilo_pass_store_events_provider_event',
      SUBSCRIPTION_INDEX_NAME,
      'IDX_kilo_pass_store_events_app_account_token',
      INDEX_NAME,
    ]);
    expect(indexes.get('UQ_kilo_pass_store_events_provider_event')).toEqual({
      columns: [
        { name: 'payment_provider', order: 'asc', nulls: 'last' },
        { name: 'event_id', order: 'asc', nulls: 'last' },
      ],
      unique: true,
      concurrently: false,
      where: null,
    });
    expect(indexes.get(SUBSCRIPTION_INDEX_NAME)).toEqual({
      columns: [
        { name: 'payment_provider', order: 'asc', nulls: 'last' },
        { name: 'provider_subscription_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: false,
      where: null,
    });
    expect(indexes.get('IDX_kilo_pass_store_events_app_account_token')).toEqual({
      columns: [{ name: 'app_account_token', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: false,
      where: null,
    });

    const config = getTableConfig(table);
    expect(config.checks.map(check => check.name)).toEqual([
      'kilo_pass_store_events_payment_provider_check',
    ]);
    const check = config.checks[0];
    if (!check) throw new Error('missing payment_provider check constraint');
    expect(new PgDialect().sqlToQuery(check.value as SQL).sql).toBe(
      `"kilo_pass_store_events"."payment_provider" IN ('stripe', 'app_store', 'google_play')`
    );

    const appliedMigration = fs.readFileSync(
      path.join(__dirname, 'migrations', '0125_hesitant_millenium_guard.sql'),
      'utf-8'
    );
    expect(appliedMigration).toContain(
      'CREATE UNIQUE INDEX "UQ_kilo_pass_store_events_provider_event"'
    );
    expect(appliedMigration).toContain(
      'CREATE INDEX "IDX_kilo_pass_store_events_provider_subscription"'
    );
    expect(appliedMigration).toContain(
      'CREATE INDEX "IDX_kilo_pass_store_events_app_account_token"'
    );
    expect(appliedMigration).not.toContain(INDEX_NAME);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(590);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0589_user_activity_tokens_lower_token_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(
          migrationsDir,
          'meta',
          `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
        ),
        'utf-8'
      )
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(previousSnapshot.id).toBe('00000000-0000-4000-8000-000000000589');
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'payment_provider', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'provider_transaction_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: EXPECTED_WHERE_SQL,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');

    const snapshotPath = path.join(
      migrationsDir,
      'meta',
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents -- drizzle-kit API types
    const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string } = JSON.parse(
      fs.readFileSync(snapshotPath, 'utf-8')
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema, latestSnapshot.id);
    const pending = await generateMigration(latestSnapshot, currentSchema);

    expect(pending).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("payment_provider","provider_transaction_id") WHERE ${EXPECTED_WHERE_SQL};`,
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

  it('excludes unprocessed and transactionless events while matching lookup filters', () => {
    const rows = buildRows();
    const indexedRows = rows.filter(matchesPartialIndexPredicate);
    expect(indexedRows.length).toBeGreaterThan(0);
    expect(indexedRows.length).toBeLessThan(rows.length);
    for (const row of rows) {
      if (row.processed_at === null || row.provider_transaction_id === null) {
        expect(matchesPartialIndexPredicate(row)).toBe(false);
      }
    }
    const lookups = buildLookups();
    const lookupsByKey = new Map<string, RefundLookup>();
    for (const lookup of lookups) {
      lookupsByKey.set(`${lookup.paymentProvider}\u0000${lookup.key}`, lookup);
    }
    for (const row of rows) {
      if (
        row.processed_at === null ||
        row.notification_type === null ||
        !REFUND_TYPES.includes(row.notification_type)
      ) {
        continue;
      }
      if (row.payment_provider !== 'app_store' && row.payment_provider !== 'google_play') {
        continue;
      }
      const keys = [row.provider_transaction_id];
      if (row.payment_provider === 'google_play') keys.push(row.provider_subscription_id);
      for (const key of keys) {
        if (key === null) continue;
        const lookup = lookupsByKey.get(`${row.payment_provider}\u0000${key}`);
        if (lookup && matchesRefundLookup(row, lookup)) {
          const coveredByTransactionIndex =
            matchesPartialIndexPredicate(row) && row.provider_transaction_id === key;
          const coveredBySubscriptionIndex =
            row.payment_provider === 'google_play' && row.provider_subscription_id === key;
          expect(coveredByTransactionIndex || coveredBySubscriptionIndex).toBe(true);
        }
      }
    }
  });

  it('reduces structural store refund lookup work without changing matches', () => {
    const rows = buildRows();
    const lookups = buildLookups();
    const indexes = indexDefinitions(schema.kilo_pass_store_events);
    const indexed = refundLookupWork(indexes, rows, lookups);
    const unindexed = refundLookupWork(new Map(), rows, lookups);

    expect(unindexed).toEqual({
      scannedRows: ROWS_PER_PROVIDER * LOOKUPS_PER_PROVIDER * 2,
      matched: indexed.matched,
      bitmapOrLookups: 0,
      indexed: false,
    });
    expect(indexed.indexed).toBe(true);
    expect(indexed.matched).toBeGreaterThan(0);
    expect(indexed.bitmapOrLookups).toBeGreaterThan(0);
    expect(indexed.scannedRows).toBeGreaterThan(0);
    expect(indexed.scannedRows).toBeLessThan(unindexed.scannedRows / 100);
  });
});
