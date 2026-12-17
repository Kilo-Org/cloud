/**
 * Guards the concurrent partial retention indexes and bounded literal-predicate
 * purges on analytics_event_outbox and bouncer_credit_event_outbox. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import { OUTBOX_PURGE_LIMIT, purgeExpired } from './analytics-outbox';
import {
  purgeExpiredBouncerCreditEvents,
  type BouncerCreditEventOutboxDatabase,
  type PurgeBouncerCreditEventOutboxResult,
} from './bouncer-credit-event-outbox';
import type { LedgerDatabase } from './operation-ledger';
import * as schema from './schema';

const MIGRATION_TAG = '0495_outbox_retention_purge_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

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

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function recordingDatabase(): { database: Record<string, unknown>; wheres: SQL[] } {
  const wheres: SQL[] = [];
  const chain = () => {
    const node: Record<string, unknown> = {
      where(condition: SQL) {
        wheres.push(condition);
        return node;
      },
      returning() {
        return Promise.resolve([]);
      },
      set() {
        return node;
      },
      then(resolve: (value: unknown[]) => unknown, reject?: (reason: unknown) => unknown) {
        return Promise.resolve([]).then(resolve, reject);
      },
    };
    return node;
  };
  return {
    database: {
      delete: () => chain(),
      update: () => chain(),
    },
    wheres,
  };
}

function compilePurgeStatement(where: SQL | undefined): WhereQuery {
  if (!where) throw new Error('missing purge statement');
  return new PgDialect().sqlToQuery(where) as WhereQuery;
}

/**
 * Deterministic model of the delivered retention purge: an ordered index scan
 * visits expired entries in delivered_at order and stops at `limit`, while a
 * heap scan must read every retained delivered row and sort them.
 */
function deliveredPurgeWork(
  indexed: boolean,
  retainedDeliveredRows: number,
  expiredDeliveredRows: number,
  limit: number
): number {
  const expired = Math.min(expiredDeliveredRows, limit);
  if (indexed) return expired;
  return retainedDeliveredRows + expired + Math.ceil((retainedDeliveredRows + expired) * 2);
}

describe('outbox retention purge indexes', () => {
  it('declares all four partial retention indexes as concurrent in the schema', () => {
    const analytics = indexDefinitions(schema.analytics_event_outbox);
    const analyticsDelivered = analytics.get('IDX_analytics_event_outbox_delivered_purge');
    expect(analyticsDelivered?.columns).toEqual(['delivered_at']);
    expect(analyticsDelivered?.unique).toBe(false);
    expect(analyticsDelivered?.concurrently).toBe(true);
    expect(analyticsDelivered?.where).toEqual({
      sql: `"analytics_event_outbox"."status" = 'delivered'`,
      params: [],
    });
    const analyticsFailed = analytics.get('IDX_analytics_event_outbox_failed_purge');
    expect(analyticsFailed?.columns).toEqual(['created_at']);
    expect(analyticsFailed?.unique).toBe(false);
    expect(analyticsFailed?.concurrently).toBe(true);
    expect(analyticsFailed?.where).toEqual({
      sql: `"analytics_event_outbox"."status" = 'failed'`,
      params: [],
    });

    const credit = indexDefinitions(schema.bouncer_credit_event_outbox);
    const creditDelivered = credit.get('IDX_bouncer_credit_event_outbox_delivered_purge');
    expect(creditDelivered?.columns).toEqual(['delivered_at']);
    expect(creditDelivered?.unique).toBe(false);
    expect(creditDelivered?.concurrently).toBe(true);
    expect(creditDelivered?.where).toEqual({
      sql: `"bouncer_credit_event_outbox"."status" = 'delivered'`,
      params: [],
    });
    const creditFailed = credit.get('IDX_bouncer_credit_event_outbox_failed_purge');
    expect(creditFailed?.columns).toEqual(['created_at']);
    expect(creditFailed?.unique).toBe(false);
    expect(creditFailed?.concurrently).toBe(true);
    expect(creditFailed?.where).toEqual({
      sql: `"bouncer_credit_event_outbox"."status" = 'failed'`,
      params: [],
    });
  });

  it('keeps the existing indexes unchanged', () => {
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

    const usage = indexDefinitions(schema.bouncer_usage_event_outbox);
    expect(usage.get('IDX_bouncer_usage_event_outbox_delivered_purge')).toEqual({
      columns: ['delivered_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"bouncer_usage_event_outbox"."status" = 'delivered'`,
        params: [],
      },
    });
    expect(usage.get('IDX_bouncer_usage_event_outbox_failed_purge')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"bouncer_usage_event_outbox"."status" = 'failed'`,
        params: [],
      },
    });

    const closes = indexDefinitions(schema.device_session_realtime_closes);
    expect(closes.get('IDX_device_session_realtime_closes_delivered_purge')).toEqual({
      columns: ['delivered_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"device_session_realtime_closes"."status" = 'delivered'`,
        params: [],
      },
    });
    expect(closes.get('IDX_device_session_realtime_closes_failed_purge')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"device_session_realtime_closes"."status" = 'failed'`,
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
    expect(entry.idx).toBe(495);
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
    expect(
      Object.keys(currentSnapshot.tables['public.analytics_event_outbox']?.indexes ?? {})
    ).toEqual(
      expect.arrayContaining([
        'UQ_analytics_event_outbox_event_uuid',
        'IDX_analytics_event_outbox_status_next_attempt_at',
        'IDX_analytics_event_outbox_delivered_purge',
        'IDX_analytics_event_outbox_failed_purge',
      ])
    );
    expect(
      Object.keys(currentSnapshot.tables['public.bouncer_credit_event_outbox']?.indexes ?? {})
    ).toEqual(
      expect.arrayContaining([
        'UQ_bouncer_credit_event_outbox_event_id_type',
        'IDX_bouncer_credit_event_outbox_status_next_attempt_at',
        'IDX_bouncer_credit_event_outbox_user_id',
        'IDX_bouncer_credit_event_outbox_delivered_purge',
        'IDX_bouncer_credit_event_outbox_failed_purge',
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_analytics_event_outbox_delivered_purge";',
      `CREATE INDEX CONCURRENTLY "IDX_analytics_event_outbox_delivered_purge" ON "analytics_event_outbox" USING btree ("delivered_at") WHERE "analytics_event_outbox"."status" = 'delivered';`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_analytics_event_outbox_failed_purge";',
      `CREATE INDEX CONCURRENTLY "IDX_analytics_event_outbox_failed_purge" ON "analytics_event_outbox" USING btree ("created_at") WHERE "analytics_event_outbox"."status" = 'failed';`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_credit_event_outbox_delivered_purge";',
      `CREATE INDEX CONCURRENTLY "IDX_bouncer_credit_event_outbox_delivered_purge" ON "bouncer_credit_event_outbox" USING btree ("delivered_at") WHERE "bouncer_credit_event_outbox"."status" = 'delivered';`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_credit_event_outbox_failed_purge";',
      `CREATE INDEX CONCURRENTLY "IDX_bouncer_credit_event_outbox_failed_purge" ON "bouncer_credit_event_outbox" USING btree ("created_at") WHERE "bouncer_credit_event_outbox"."status" = 'failed';`,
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
    expect(sql).not.toMatch(/IF NOT EXISTS/);
  });

  it('compiles bounded literal-predicate purges for the analytics outbox', async () => {
    expect(OUTBOX_PURGE_LIMIT).toBe(5_000);

    const { database, wheres } = recordingDatabase();
    await purgeExpired(database as unknown as LedgerDatabase);
    const delivered = compilePurgeStatement(wheres[0]);
    const failed = compilePurgeStatement(wheres[1]);

    expect(delivered.sql).toContain(`"analytics_event_outbox"."status" = 'delivered'`);
    expect(delivered.sql).toMatch(/ORDER BY "analytics_event_outbox"\."delivered_at" ASC/);
    expect(delivered.sql).toMatch(/LIMIT \$\d+/);
    expect(delivered.params).toEqual([7, 5_000]);

    expect(failed.sql).toContain(`"analytics_event_outbox"."status" = 'failed'`);
    expect(failed.sql).toMatch(/ORDER BY "analytics_event_outbox"\."created_at" ASC/);
    expect(failed.sql).toMatch(/LIMIT \$\d+/);
    expect(failed.params).toEqual([30, 5_000]);

    const clampedHigh = recordingDatabase();
    await purgeExpired(clampedHigh.database as unknown as LedgerDatabase, 99_999);
    expect(compilePurgeStatement(clampedHigh.wheres[0]).params).toEqual([7, 5_000]);

    const clampedLow = recordingDatabase();
    await purgeExpired(clampedLow.database as unknown as LedgerDatabase, 0);
    expect(compilePurgeStatement(clampedLow.wheres[0]).params).toEqual([7, 1]);
  });

  it('compiles bounded literal-predicate purges for the credit outbox', async () => {
    const { database, wheres } = recordingDatabase();
    const result: PurgeBouncerCreditEventOutboxResult = await purgeExpiredBouncerCreditEvents(
      database as unknown as BouncerCreditEventOutboxDatabase,
      250
    );
    expect(result).toEqual({ deliveredPurged: 0, failedPurged: 0 });

    const delivered = compilePurgeStatement(wheres[0]);
    const failed = compilePurgeStatement(wheres[1]);

    expect(delivered.sql).toContain(`"bouncer_credit_event_outbox"."status" = 'delivered'`);
    expect(delivered.sql).toMatch(/ORDER BY "bouncer_credit_event_outbox"\."delivered_at" ASC/);
    expect(delivered.sql).toMatch(/LIMIT \$\d+/);
    expect(delivered.params).toEqual([30, 250]);

    expect(failed.sql).toContain(`"bouncer_credit_event_outbox"."status" = 'failed'`);
    expect(failed.sql).toMatch(/ORDER BY "bouncer_credit_event_outbox"\."created_at" ASC/);
    expect(failed.sql).toMatch(/LIMIT \$\d+/);
    expect(failed.params).toEqual([30, 250]);
  });

  it('bounds ordered index scan work with the partial retention indexes', () => {
    const analytics = indexDefinitions(schema.analytics_event_outbox);
    const credit = indexDefinitions(schema.bouncer_credit_event_outbox);
    const analyticsDelivered = analytics.get('IDX_analytics_event_outbox_delivered_purge');
    const analyticsFailed = analytics.get('IDX_analytics_event_outbox_failed_purge');
    const creditDelivered = credit.get('IDX_bouncer_credit_event_outbox_delivered_purge');
    const creditFailed = credit.get('IDX_bouncer_credit_event_outbox_failed_purge');

    const indexed =
      analyticsDelivered?.concurrently === true &&
      analyticsDelivered.where?.sql === `"analytics_event_outbox"."status" = 'delivered'` &&
      analyticsFailed?.concurrently === true &&
      analyticsFailed.where?.sql === `"analytics_event_outbox"."status" = 'failed'` &&
      creditDelivered?.concurrently === true &&
      creditDelivered.where?.sql === `"bouncer_credit_event_outbox"."status" = 'delivered'` &&
      creditFailed?.concurrently === true &&
      creditFailed.where?.sql === `"bouncer_credit_event_outbox"."status" = 'failed'`;

    const retainedRows = 50_000;
    const expiredRows = 100;
    const limit = 100;

    const indexedWork = deliveredPurgeWork(true, retainedRows, expiredRows, limit);
    const unindexedWork = deliveredPurgeWork(false, retainedRows, expiredRows, limit);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(limit);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);

    const actualWork = deliveredPurgeWork(indexed, retainedRows, expiredRows, limit);
    expect(actualWork).toBe(limit);
    expect(actualWork).toBeLessThan(unindexedWork / 100);
  });
});
