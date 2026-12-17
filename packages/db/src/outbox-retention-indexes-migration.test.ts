/**
 * Guards the concurrent partial retention indexes and bounded literal-predicate
 * purges for analytics_event_outbox and bouncer_credit_event_outbox. Like
 * `migration-journal.test.ts` this reads generated files and schema definitions
 * and compiles Drizzle SQL only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import { OUTBOX_PURGE_LIMIT, purgeExpired, type PurgeExpiredResult } from './analytics-outbox';
import {
  BOUNCER_CREDIT_EVENT_OUTBOX_DELIVERED_RETENTION_DAYS,
  BOUNCER_CREDIT_EVENT_OUTBOX_FAILED_RETENTION_DAYS,
  purgeExpiredBouncerCreditEvents,
  type BouncerCreditEventOutboxDatabase,
} from './bouncer-credit-event-outbox';
import type { LedgerDatabase } from './operation-ledger';
import * as schema from './schema';

const MIGRATION_TAG = '0502_outbox_retention_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };
type CompiledQuery = { sql: string; params: unknown[] };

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

function emptyResult() {
  return Object.assign(Promise.resolve([] as unknown[]), {
    returning: () => Promise.resolve([]),
  });
}

type FakeUpdateBuilder = {
  set(): FakeUpdateBuilder;
  where(): ReturnType<typeof emptyResult>;
};

function fakeLedgerDatabase(target: PgTable): {
  db: LedgerDatabase;
  queries: CompiledQuery[];
} {
  const queries: CompiledQuery[] = [];
  const dialect = new PgDialect();
  const builder: FakeUpdateBuilder = {
    set() {
      return builder;
    },
    where() {
      return emptyResult();
    },
  };
  const db = {
    delete: (deletedTable: PgTable) => {
      return {
        where(condition: unknown) {
          if (deletedTable === target) {
            queries.push(dialect.sqlToQuery(condition as SQL));
          }
          return emptyResult();
        },
      };
    },
    update: () => builder,
  } as unknown as LedgerDatabase;
  return { db, queries };
}

function fakeBouncerDatabase(target: PgTable): {
  db: BouncerCreditEventOutboxDatabase;
  queries: CompiledQuery[];
} {
  const queries: CompiledQuery[] = [];
  const dialect = new PgDialect();
  const db = {
    delete: (deletedTable: PgTable) => {
      return {
        where(condition: unknown) {
          if (deletedTable === target) {
            queries.push(dialect.sqlToQuery(condition as SQL));
          }
          return emptyResult();
        },
      };
    },
  } as unknown as BouncerCreditEventOutboxDatabase;
  return { db, queries };
}

function assertPurgeQueries(
  tableName: string,
  queries: CompiledQuery[],
  expected: {
    deliveredDays: number;
    failedDays: number;
    limit: number;
  }
): void {
  expect(queries).toHaveLength(2);
  const [delivered, failed] = queries;
  if (!delivered || !failed) throw new Error('missing purge query');

  expect(delivered.sql).toContain(`"${tableName}"."status" = 'delivered'`);
  expect(delivered.sql).toContain(
    `"${tableName}"."delivered_at" < now() - make_interval(days => $1)`
  );
  expect(delivered.sql).toContain(`ORDER BY "${tableName}"."delivered_at" ASC`);
  expect(delivered.sql).toContain('LIMIT $2');
  expect(delivered.sql).not.toMatch(/"status" = \$\d+/);

  expect(failed.sql).toContain(`"${tableName}"."status" = 'failed'`);
  expect(failed.sql).toContain(`"${tableName}"."created_at" < now() - make_interval(days => $1)`);
  expect(failed.sql).toContain(`ORDER BY "${tableName}"."created_at" ASC`);
  expect(failed.sql).toContain('LIMIT $2');
  expect(failed.sql).not.toMatch(/"status" = \$\d+/);

  expect(delivered.params).toEqual([expected.deliveredDays, expected.limit]);
  expect(failed.params).toEqual([expected.failedDays, expected.limit]);
}

describe('outbox retention indexes and bounded purges', () => {
  it('declares both partial retention indexes as concurrent on each outbox table', () => {
    const analytics = indexDefinitions(schema.analytics_event_outbox);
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
  });

  it('keeps the existing analytics and credit outbox indexes untouched', () => {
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
  });

  it('links the generated snapshot to the previous migration and records all four indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(502);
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
      Object.keys(currentSnapshot.tables['public.analytics_event_outbox']?.indexes ?? {}).sort()
    ).toEqual([
      'IDX_analytics_event_outbox_delivered_purge',
      'IDX_analytics_event_outbox_failed_purge',
      'IDX_analytics_event_outbox_status_next_attempt_at',
      'UQ_analytics_event_outbox_event_uuid',
    ]);
    expect(
      Object.keys(
        currentSnapshot.tables['public.bouncer_credit_event_outbox']?.indexes ?? {}
      ).sort()
    ).toEqual([
      'IDX_bouncer_credit_event_outbox_delivered_purge',
      'IDX_bouncer_credit_event_outbox_failed_purge',
      'IDX_bouncer_credit_event_outbox_status_next_attempt_at',
      'IDX_bouncer_credit_event_outbox_user_id',
      'UQ_bouncer_credit_event_outbox_event_id_type',
    ]);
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

  it('breaks out all four retry-safe concurrent index builds with no blocking DDL', () => {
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
  });

  it('purges analytics_event_outbox in bounded literal-predicate batches', async () => {
    const { db, queries } = fakeLedgerDatabase(schema.analytics_event_outbox);
    const result: PurgeExpiredResult = await purgeExpired(db);
    expect(result).toEqual({
      outboxDeliveredPurged: 0,
      outboxFailedPurged: 0,
      expiredUnsettledLedgerSettled: 0,
    });
    assertPurgeQueries('analytics_event_outbox', queries, {
      deliveredDays: 7,
      failedDays: 30,
      limit: OUTBOX_PURGE_LIMIT,
    });
  });

  it('clamps the analytics purge limit to the configured bound', async () => {
    const over = fakeLedgerDatabase(schema.analytics_event_outbox);
    await purgeExpired(over.db, OUTBOX_PURGE_LIMIT * 4);
    assertPurgeQueries('analytics_event_outbox', over.queries, {
      deliveredDays: 7,
      failedDays: 30,
      limit: OUTBOX_PURGE_LIMIT,
    });

    const under = fakeLedgerDatabase(schema.analytics_event_outbox);
    await purgeExpired(under.db, 0);
    assertPurgeQueries('analytics_event_outbox', under.queries, {
      deliveredDays: 7,
      failedDays: 30,
      limit: 1,
    });

    const custom = fakeLedgerDatabase(schema.analytics_event_outbox);
    await purgeExpired(custom.db, 250);
    assertPurgeQueries('analytics_event_outbox', custom.queries, {
      deliveredDays: 7,
      failedDays: 30,
      limit: 250,
    });
  });

  it('purges bouncer_credit_event_outbox with literal predicates and bounds', async () => {
    const { db, queries } = fakeBouncerDatabase(schema.bouncer_credit_event_outbox);
    const result = await purgeExpiredBouncerCreditEvents(db, 250);
    expect(result).toEqual({ deliveredPurged: 0, failedPurged: 0 });
    assertPurgeQueries('bouncer_credit_event_outbox', queries, {
      deliveredDays: BOUNCER_CREDIT_EVENT_OUTBOX_DELIVERED_RETENTION_DAYS,
      failedDays: BOUNCER_CREDIT_EVENT_OUTBOX_FAILED_RETENTION_DAYS,
      limit: 250,
    });
  });
});
