/**
 * Guards the concurrent partial indexes for the resubscribe seat-purchase
 * lookups:
 * - `IDX_organization_seats_org_ended_expires_at` on
 *   `organization_seats_purchases (organization_id, expires_at DESC NULLS FIRST)`
 *   `WHERE subscription_status = 'ended'`
 * - `IDX_organization_seats_org_sub_active_created_at` on
 *   `organization_seats_purchases (organization_id, subscription_stripe_id,
 *   created_at DESC NULLS FIRST)` `WHERE subscription_status <> 'ended'`
 * Like `migration-journal.test.ts` this reads generated files, schema
 * definitions, and pure row-scan simulations only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0570_organization_seats_purchases_lookup_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ENDED_INDEX_NAME = 'IDX_organization_seats_org_ended_expires_at';
const ACTIVE_INDEX_NAME = 'IDX_organization_seats_org_sub_active_created_at';
const ENDED_WHERE = `"organization_seats_purchases"."subscription_status" = 'ended'`;
const ACTIVE_WHERE = `"organization_seats_purchases"."subscription_status" <> 'ended'`;

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};
type ComparableValue = string | number | null;
type Row = {
  organization_id: string;
  subscription_stripe_id: string;
  subscription_status: string;
  expires_at: number;
  created_at: number;
  seat_count: number;
};

function indexDefinitions(): Map<string, DeclaredIndex> {
  const config = getTableConfig(schema.organization_seats_purchases);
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

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readJournal() {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

function readSnapshot(idx: number): {
  id: string;
  prevId: string;
  tables: Record<string, { indexes: Record<string, unknown> }>;
} {
  return JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        'migrations',
        'meta',
        `${idx.toString().padStart(4, '0')}_snapshot.json`
      ),
      'utf-8'
    )
  );
}

const asc = (name: string): IndexColumn => ({ name, order: 'asc', nulls: 'last' });
const descNullsFirst = (name: string): IndexColumn => ({ name, order: 'desc', nulls: 'first' });

function compareValues(left: ComparableValue, right: ComparableValue, nulls: string): number {
  if (left === right) return 0;
  if (left === null) return nulls === 'first' ? -1 : 1;
  if (right === null) return nulls === 'first' ? 1 : -1;
  return left < right ? -1 : 1;
}

function valueOf(row: Row, column: string): ComparableValue {
  if (column === 'organization_id') return row.organization_id;
  if (column === 'subscription_stripe_id') return row.subscription_stripe_id;
  if (column === 'expires_at') return row.expires_at;
  if (column === 'created_at') return row.created_at;
  throw new Error(`Unsupported index column: ${column}`);
}

function buildIndex(
  rows: readonly Row[],
  index: DeclaredIndex,
  matchesPartialPredicate: (row: Row) => boolean
): Row[] {
  return rows.filter(matchesPartialPredicate).sort((left, right) => {
    for (const column of index.columns) {
      const comparison = compareValues(
        valueOf(left, column.name),
        valueOf(right, column.name),
        column.nulls
      );
      if (comparison !== 0) return column.order === 'desc' ? -comparison : comparison;
    }
    return 0;
  });
}

function lowerBound(entries: readonly Row[], isBeforeProbe: (entry: Row) => boolean): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const entry = entries[middle];
    if (entry !== undefined && isBeforeProbe(entry)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

type LookupResult = { row: Row | undefined; indexEntries: number };

function latestEndedForOrganization(
  rows: readonly Row[],
  indexes: Map<string, DeclaredIndex>,
  organizationId: string
): LookupResult {
  const index = indexes.get(ENDED_INDEX_NAME);
  if (!index) throw new Error('missing ended index');
  const entries = buildIndex(rows, index, row => row.subscription_status === 'ended');
  const start = lowerBound(entries, row => row.organization_id < organizationId);
  const end = lowerBound(entries, row => row.organization_id <= organizationId);
  return { row: entries[start], indexEntries: end - start };
}

function latestActiveForOrganizationSubscription(
  rows: readonly Row[],
  indexes: Map<string, DeclaredIndex>,
  organizationId: string,
  subscriptionStripeId: string
): LookupResult {
  const index = indexes.get(ACTIVE_INDEX_NAME);
  if (!index) throw new Error('missing active index');
  const entries = buildIndex(rows, index, row => row.subscription_status !== 'ended');
  const start = lowerBound(
    entries,
    row =>
      row.organization_id < organizationId ||
      (row.organization_id === organizationId && row.subscription_stripe_id < subscriptionStripeId)
  );
  const end = lowerBound(
    entries,
    row =>
      row.organization_id < organizationId ||
      (row.organization_id === organizationId && row.subscription_stripe_id <= subscriptionStripeId)
  );
  return { row: entries[start], indexEntries: end - start };
}

describe('organization_seats_purchases resubscribe lookup indexes', () => {
  it('declares the concurrent partial composite indexes in the schema', () => {
    const indexes = indexDefinitions();

    expect(indexes.get(ENDED_INDEX_NAME)).toEqual({
      columns: [asc('organization_id'), descNullsFirst('expires_at')],
      unique: false,
      concurrently: true,
      where: { sql: ENDED_WHERE, params: [] },
    });
    expect(indexes.get(ACTIVE_INDEX_NAME)).toEqual({
      columns: [
        asc('organization_id'),
        asc('subscription_stripe_id'),
        descNullsFirst('created_at'),
      ],
      unique: false,
      concurrently: true,
      where: { sql: ACTIVE_WHERE, params: [] },
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(570);
    expect(entry.tag).toBe(MIGRATION_TAG);

    const previous = journal.entries.find(candidate => candidate.idx === 569);
    expect(previous?.tag).toBe('0569_polite_gambit');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(569);
    const snapshot = readSnapshot(570);
    expect(snapshot.prevId).toBe(previousSnapshot.id);

    const indexes = snapshot.tables['public.organization_seats_purchases']?.indexes;
    expect(indexes?.[ENDED_INDEX_NAME]).toEqual({
      name: ENDED_INDEX_NAME,
      columns: [
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'expires_at', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      where: ENDED_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(indexes?.[ACTIVE_INDEX_NAME]).toEqual({
      name: ACTIVE_INDEX_NAME,
      columns: [
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'subscription_stripe_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      where: ACTIVE_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');

    const snapshotPath = path.join(
      __dirname,
      'migrations',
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${ENDED_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ENDED_INDEX_NAME}" ON "organization_seats_purchases" USING btree ("organization_id","expires_at" DESC NULLS FIRST) WHERE "organization_seats_purchases"."subscription_status" = 'ended';`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ACTIVE_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ACTIVE_INDEX_NAME}" ON "organization_seats_purchases" USING btree ("organization_id","subscription_stripe_id","created_at" DESC NULLS FIRST) WHERE "organization_seats_purchases"."subscription_status" <> 'ended';`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS/);
  });

  it('scopes ended and active lookups to the resubscribe organization', () => {
    const indexes = indexDefinitions();
    const organizationId = 'org-resubscribe';
    const otherOrganizationId = 'org-other';
    const sharedSubscriptionId = 'sub-shared';
    const rows: Row[] = [
      {
        organization_id: organizationId,
        subscription_stripe_id: sharedSubscriptionId,
        subscription_status: 'ended',
        expires_at: 100,
        created_at: 50,
        seat_count: 0,
      },
      {
        organization_id: organizationId,
        subscription_stripe_id: sharedSubscriptionId,
        subscription_status: 'ended',
        expires_at: 200,
        created_at: 60,
        seat_count: 0,
      },
      {
        organization_id: organizationId,
        subscription_stripe_id: sharedSubscriptionId,
        subscription_status: 'active',
        expires_at: 500,
        created_at: 300,
        seat_count: 5,
      },
      {
        organization_id: organizationId,
        subscription_stripe_id: sharedSubscriptionId,
        subscription_status: 'active',
        expires_at: 400,
        created_at: 250,
        seat_count: 7,
      },
      {
        organization_id: otherOrganizationId,
        subscription_stripe_id: sharedSubscriptionId,
        subscription_status: 'active',
        expires_at: 900,
        created_at: 999,
        seat_count: 50,
      },
      {
        organization_id: otherOrganizationId,
        subscription_stripe_id: 'sub-other',
        subscription_status: 'ended',
        expires_at: 900,
        created_at: 900,
        seat_count: 0,
      },
    ];
    for (let i = 0; i < 600; i++) {
      rows.push({
        organization_id: `org-${i % 30}`,
        subscription_stripe_id: `sub-${i % 20}`,
        subscription_status: i % 3 === 0 ? 'ended' : 'active',
        expires_at: 10_000 + i,
        created_at: 10_000 + i,
        seat_count: i % 9,
      });
    }

    const ended = latestEndedForOrganization(rows, indexes, organizationId);
    expect(ended.row).toMatchObject({
      organization_id: organizationId,
      subscription_status: 'ended',
      expires_at: 200,
    });
    expect(ended.indexEntries).toBe(2);
    expect(ended.indexEntries).toBeLessThan(rows.length);

    const active = latestActiveForOrganizationSubscription(
      rows,
      indexes,
      organizationId,
      sharedSubscriptionId
    );
    expect(active.row).toMatchObject({
      organization_id: organizationId,
      subscription_stripe_id: sharedSubscriptionId,
      subscription_status: 'active',
      seat_count: 5,
      created_at: 300,
    });
    expect(active.indexEntries).toBe(2);
    expect(active.indexEntries).toBeLessThan(rows.length);

    const unscopedActive = rows
      .filter(row => row.subscription_stripe_id === sharedSubscriptionId)
      .filter(row => row.subscription_status !== 'ended')
      .sort((left, right) => right.created_at - left.created_at)[0];
    expect(unscopedActive).toMatchObject({
      organization_id: otherOrganizationId,
      seat_count: 50,
    });
  });
});
