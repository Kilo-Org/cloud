/**
 * Guards the concurrent partial claim and reclaim indexes on the three durable
 * outbox tables, plus the distinct_id lookup index used by user soft deletion.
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

const MIGRATION_TAG = '0575_outbox_claim_reclaim_distinct_id_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

const ANALYTICS_PENDING_CLAIM = 'IDX_analytics_event_outbox_pending_claim';
const ANALYTICS_DISTINCT_ID = 'IDX_analytics_event_outbox_distinct_id';
const CREDIT_PENDING_CLAIM = 'IDX_bouncer_credit_event_outbox_pending_claim';
const CREDIT_SENDING_RECLAIM = 'IDX_bouncer_credit_event_outbox_sending_reclaim';
const USAGE_SENDING_RECLAIM = 'IDX_bouncer_usage_event_outbox_sending_reclaim';

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

type IndexMap = ReturnType<typeof indexDefinitions>;

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

/**
 * Deterministic model of an ordered claim/reclaim sweep or a distinct_id
 * deletion lookup: a matching index visits only the selected live rows, while
 * a heap scan reads every retained terminal row and sorts or filters them.
 */
function sweepWork(
  indexed: boolean,
  retainedTerminalRows: number,
  selectedRows: number,
  limit: number
): number {
  const selected = Math.min(selectedRows, limit);
  if (indexed) return selected;
  return retainedTerminalRows + selected + Math.ceil((retainedTerminalRows + selected) * 2);
}

describe('outbox claim, reclaim, and distinct_id indexes', () => {
  it('declares the concurrent partial claim and distinct_id indexes on analytics_event_outbox', () => {
    const indexes = indexDefinitions(schema.analytics_event_outbox);

    const pendingClaim = indexes.get(ANALYTICS_PENDING_CLAIM);
    expect(pendingClaim?.columns).toEqual(['created_at', 'id']);
    expect(pendingClaim?.unique).toBe(false);
    expect(pendingClaim?.concurrently).toBe(true);
    expect(pendingClaim?.where).toEqual({
      sql: `"analytics_event_outbox"."status" = 'pending'`,
      params: [],
    });

    const distinctId = indexes.get(ANALYTICS_DISTINCT_ID);
    expect(distinctId?.columns).toEqual(['distinct_id']);
    expect(distinctId?.unique).toBe(false);
    expect(distinctId?.concurrently).toBe(true);
    expect(distinctId?.where).toBeNull();
  });

  it('declares the concurrent partial claim and reclaim indexes on bouncer_credit_event_outbox', () => {
    const indexes = indexDefinitions(schema.bouncer_credit_event_outbox);

    const pendingClaim = indexes.get(CREDIT_PENDING_CLAIM);
    expect(pendingClaim?.columns).toEqual(['created_at', 'id']);
    expect(pendingClaim?.unique).toBe(false);
    expect(pendingClaim?.concurrently).toBe(true);
    expect(pendingClaim?.where).toEqual({
      sql: `"bouncer_credit_event_outbox"."status" = 'pending'`,
      params: [],
    });

    const sendingReclaim = indexes.get(CREDIT_SENDING_RECLAIM);
    expect(sendingReclaim?.columns).toEqual(['claimed_at', 'id']);
    expect(sendingReclaim?.unique).toBe(false);
    expect(sendingReclaim?.concurrently).toBe(true);
    expect(sendingReclaim?.where).toEqual({
      sql: `"bouncer_credit_event_outbox"."status" = 'sending'`,
      params: [],
    });
  });

  it('declares the concurrent partial reclaim index on bouncer_usage_event_outbox', () => {
    const indexes = indexDefinitions(schema.bouncer_usage_event_outbox);

    const sendingReclaim = indexes.get(USAGE_SENDING_RECLAIM);
    expect(sendingReclaim?.columns).toEqual(['claimed_at', 'id']);
    expect(sendingReclaim?.unique).toBe(false);
    expect(sendingReclaim?.concurrently).toBe(true);
    expect(sendingReclaim?.where).toEqual({
      sql: `"bouncer_usage_event_outbox"."status" = 'sending'`,
      params: [],
    });
  });

  it('keeps the existing outbox indexes and retention indexes unchanged', () => {
    const analytics = indexDefinitions(schema.analytics_event_outbox);
    expect(analytics.get('UQ_analytics_event_outbox_event_uuid')).toEqual({
      columns: ['event_uuid'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(analytics.get('IDX_analytics_event_outbox_status_next_attempt_at')).toEqual({
      columns: ['status', 'next_attempt_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(analytics.get('IDX_analytics_event_outbox_delivered_purge')).toEqual({
      columns: ['delivered_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"analytics_event_outbox"."status" = 'delivered'`,
        params: [],
      },
    });
    expect(analytics.get('IDX_analytics_event_outbox_failed_purge')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"analytics_event_outbox"."status" = 'failed'`,
        params: [],
      },
    });

    const credit = indexDefinitions(schema.bouncer_credit_event_outbox);
    expect(credit.get('UQ_bouncer_credit_event_outbox_event_id_type')).toEqual({
      columns: ['event_id', 'event_type'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(credit.get('IDX_bouncer_credit_event_outbox_status_next_attempt_at')).toEqual({
      columns: ['status', 'next_attempt_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(credit.get('IDX_bouncer_credit_event_outbox_user_id')).toEqual({
      columns: ['user_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(credit.get('IDX_bouncer_credit_event_outbox_delivered_purge')).toEqual({
      columns: ['delivered_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"bouncer_credit_event_outbox"."status" = 'delivered'`,
        params: [],
      },
    });
    expect(credit.get('IDX_bouncer_credit_event_outbox_failed_purge')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"bouncer_credit_event_outbox"."status" = 'failed'`,
        params: [],
      },
    });

    const usage = indexDefinitions(schema.bouncer_usage_event_outbox);
    expect(usage.get('IDX_bouncer_usage_event_outbox_delivered_purge')?.concurrently).toBe(true);
    expect(usage.get('IDX_bouncer_usage_event_outbox_failed_purge')?.concurrently).toBe(true);
    expect(usage.get('IDX_bouncer_usage_event_outbox_pending_due')).toEqual({
      columns: [
        `coalesce("bouncer_usage_event_outbox"."next_attempt_at", '-infinity'::timestamptz)`,
        'created_at',
        'id',
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"bouncer_usage_event_outbox"."status" = 'pending'`,
        params: [],
      },
    });
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(575);
    expect(entry.when).toBeGreaterThan(previous.when);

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
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);

    const analyticsIndexes = Object.keys(
      currentSnapshot.tables['public.analytics_event_outbox']?.indexes ?? {}
    );
    expect(analyticsIndexes).toEqual(
      expect.arrayContaining([
        'UQ_analytics_event_outbox_event_uuid',
        'IDX_analytics_event_outbox_status_next_attempt_at',
        'IDX_analytics_event_outbox_delivered_purge',
        'IDX_analytics_event_outbox_failed_purge',
        ANALYTICS_PENDING_CLAIM,
        ANALYTICS_DISTINCT_ID,
      ])
    );
    const creditIndexes = Object.keys(
      currentSnapshot.tables['public.bouncer_credit_event_outbox']?.indexes ?? {}
    );
    expect(creditIndexes).toEqual(
      expect.arrayContaining([
        'UQ_bouncer_credit_event_outbox_event_id_type',
        'IDX_bouncer_credit_event_outbox_status_next_attempt_at',
        'IDX_bouncer_credit_event_outbox_user_id',
        'IDX_bouncer_credit_event_outbox_delivered_purge',
        'IDX_bouncer_credit_event_outbox_failed_purge',
        CREDIT_PENDING_CLAIM,
        CREDIT_SENDING_RECLAIM,
      ])
    );
    const usageIndexes = Object.keys(
      currentSnapshot.tables['public.bouncer_usage_event_outbox']?.indexes ?? {}
    );
    expect(usageIndexes).toEqual(
      expect.arrayContaining([
        'UQ_bouncer_usage_event_outbox_request_id',
        'IDX_bouncer_usage_event_outbox_status_next_attempt_at',
        'IDX_bouncer_usage_event_outbox_user_id',
        'IDX_bouncer_usage_event_outbox_delivered_purge',
        'IDX_bouncer_usage_event_outbox_failed_purge',
        'IDX_bouncer_usage_event_outbox_pending_due',
        USAGE_SENDING_RECLAIM,
      ])
    );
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${ANALYTICS_PENDING_CLAIM}";`,
      `CREATE INDEX CONCURRENTLY "${ANALYTICS_PENDING_CLAIM}" ON "analytics_event_outbox" USING btree ("created_at","id") WHERE "analytics_event_outbox"."status" = 'pending';`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ANALYTICS_DISTINCT_ID}";`,
      `CREATE INDEX CONCURRENTLY "${ANALYTICS_DISTINCT_ID}" ON "analytics_event_outbox" USING btree ("distinct_id");`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${CREDIT_PENDING_CLAIM}";`,
      `CREATE INDEX CONCURRENTLY "${CREDIT_PENDING_CLAIM}" ON "bouncer_credit_event_outbox" USING btree ("created_at","id") WHERE "bouncer_credit_event_outbox"."status" = 'pending';`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${CREDIT_SENDING_RECLAIM}";`,
      `CREATE INDEX CONCURRENTLY "${CREDIT_SENDING_RECLAIM}" ON "bouncer_credit_event_outbox" USING btree ("claimed_at","id") WHERE "bouncer_credit_event_outbox"."status" = 'sending';`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USAGE_SENDING_RECLAIM}";`,
      `CREATE INDEX CONCURRENTLY "${USAGE_SENDING_RECLAIM}" ON "bouncer_usage_event_outbox" USING btree ("claimed_at","id") WHERE "bouncer_usage_event_outbox"."status" = 'sending';`,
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

  it('bounds ordered sweep work and distinct_id deletion work with the new indexes', () => {
    const analytics = indexDefinitions(schema.analytics_event_outbox);
    const credit = indexDefinitions(schema.bouncer_credit_event_outbox);
    const usage = indexDefinitions(schema.bouncer_usage_event_outbox);

    const pendingClaimIndexed = (table: IndexMap, name: string) => {
      const index = table.get(name);
      return (
        index?.concurrently === true &&
        index.columns.length === 2 &&
        index.columns[0] === 'created_at' &&
        index.columns[1] === 'id' &&
        index.where?.sql.endsWith(`."status" = 'pending'`) === true
      );
    };
    const reclaimIndexed = (table: IndexMap, name: string) => {
      const index = table.get(name);
      return (
        index?.concurrently === true &&
        index.columns.length === 2 &&
        index.columns[0] === 'claimed_at' &&
        index.columns[1] === 'id' &&
        index.where?.sql.endsWith(`."status" = 'sending'`) === true
      );
    };

    const analyticsClaim = pendingClaimIndexed(analytics, ANALYTICS_PENDING_CLAIM);
    const creditClaim = pendingClaimIndexed(credit, CREDIT_PENDING_CLAIM);
    const creditReclaim = reclaimIndexed(credit, CREDIT_SENDING_RECLAIM);
    const usageReclaim = reclaimIndexed(usage, USAGE_SENDING_RECLAIM);
    const distinctId = analytics.get(ANALYTICS_DISTINCT_ID);
    const distinctIdIndexed =
      distinctId?.concurrently === true &&
      distinctId.columns.length === 1 &&
      distinctId.columns[0] === 'distinct_id' &&
      distinctId.where === null;

    const retainedRows = 50_000;
    const selectedRows = 200;
    const limit = 100;
    const unindexedWork = sweepWork(false, retainedRows, selectedRows, limit);

    for (const indexed of [
      analyticsClaim,
      creditClaim,
      creditReclaim,
      usageReclaim,
      distinctIdIndexed,
    ]) {
      expect(indexed).toBe(true);
      const actualWork = sweepWork(indexed, retainedRows, selectedRows, limit);
      expect(actualWork).toBe(limit);
      expect(actualWork).toBeLessThan(unindexedWork / 100);
    }
  });
});
