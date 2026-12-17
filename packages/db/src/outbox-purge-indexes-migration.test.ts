/**
 * Guards the concurrent partial terminal-purge indexes on the durable outbox
 * tables and the bounded, literal-predicate purge queries that use them. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0486_outbox_terminal_purge_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

function findIndexDefinition(table: PgTable, name: string) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const index = config.indexes.find(candidate => candidate.config.name === name);
  if (!index) return null;
  const where = index.config.where;
  return {
    columns: index.config.columns.map(column => (column as { name: string }).name),
    unique: index.config.unique,
    concurrently: index.config.concurrently,
    where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
  };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, relativePath), 'utf-8');
}

const outboxTables = [
  ['analytics_event_outbox', schema.analytics_event_outbox],
  ['bouncer_credit_event_outbox', schema.bouncer_credit_event_outbox],
  ['bouncer_usage_event_outbox', schema.bouncer_usage_event_outbox],
  ['device_session_realtime_closes', schema.device_session_realtime_closes],
] as const;

describe('outbox terminal purge indexes', () => {
  it('declares all eight partial purge indexes as concurrent in the schema', () => {
    for (const [tableName, table] of outboxTables) {
      const delivered = findIndexDefinition(table, `IDX_${tableName}_delivered_at_delivered`);
      expect(delivered).toEqual({
        columns: ['delivered_at'],
        unique: false,
        concurrently: true,
        where: {
          sql: `"${tableName}"."status" = 'delivered'`,
          params: [],
        },
      });

      const failed = findIndexDefinition(table, `IDX_${tableName}_created_at_failed`);
      expect(failed).toEqual({
        columns: ['created_at'],
        unique: false,
        concurrently: true,
        where: {
          sql: `"${tableName}"."status" = 'failed'`,
          params: [],
        },
      });
    }
  });

  it('keeps the existing indexes, unique constraints, and check constraints unchanged', () => {
    const analytics = getTableConfig(schema.analytics_event_outbox);
    expect(analytics.indexes.map(index => index.config.name)).toEqual([
      'UQ_analytics_event_outbox_event_uuid',
      'IDX_analytics_event_outbox_status_next_attempt_at',
      'IDX_analytics_event_outbox_delivered_at_delivered',
      'IDX_analytics_event_outbox_created_at_failed',
    ]);
    expect(analytics.uniqueConstraints.map(constraint => constraint.name)).toEqual([]);

    const deviceCloses = getTableConfig(schema.device_session_realtime_closes);
    expect(deviceCloses.indexes.map(index => index.config.name)).toEqual([
      'UQ_device_session_realtime_closes_active_close',
      'IDX_device_session_realtime_closes_status_next_attempt_at',
      'IDX_device_session_realtime_closes_delivered_at_delivered',
      'IDX_device_session_realtime_closes_created_at_failed',
    ]);
    expect(deviceCloses.checks.map(check => check.name)).toEqual([
      'device_session_realtime_closes_receiver_check',
      'device_session_realtime_closes_status_check',
    ]);

    const credit = getTableConfig(schema.bouncer_credit_event_outbox);
    expect(credit.indexes.map(index => index.config.name)).toEqual([
      'UQ_bouncer_credit_event_outbox_event_id_type',
      'IDX_bouncer_credit_event_outbox_status_next_attempt_at',
      'IDX_bouncer_credit_event_outbox_user_id',
      'IDX_bouncer_credit_event_outbox_delivered_at_delivered',
      'IDX_bouncer_credit_event_outbox_created_at_failed',
    ]);
    expect(credit.uniqueConstraints.map(constraint => constraint.name)).toEqual([]);

    const usage = getTableConfig(schema.bouncer_usage_event_outbox);
    expect(usage.indexes.map(index => index.config.name)).toEqual([
      'UQ_bouncer_usage_event_outbox_request_id',
      'IDX_bouncer_usage_event_outbox_status_next_attempt_at',
      'IDX_bouncer_usage_event_outbox_user_id',
      'IDX_bouncer_usage_event_outbox_delivered_at_delivered',
      'IDX_bouncer_usage_event_outbox_created_at_failed',
    ]);
    expect(usage.uniqueConstraints.map(constraint => constraint.name)).toEqual([]);
  });

  it('keeps the outbox retention windows unchanged', () => {
    const analytics = readSource('analytics-outbox.ts');
    expect(analytics).toContain('OUTBOX_DELIVERED_RETENTION_DAYS = 7;');
    expect(analytics).toContain('OUTBOX_FAILED_RETENTION_DAYS = 30;');

    const credit = readSource('bouncer-credit-event-outbox.ts');
    expect(credit).toContain('BOUNCER_CREDIT_EVENT_OUTBOX_DELIVERED_RETENTION_DAYS = 30;');
    expect(credit).toContain('BOUNCER_CREDIT_EVENT_OUTBOX_FAILED_RETENTION_DAYS = 30;');

    const usage = readSource('bouncer-usage-event-outbox.ts');
    expect(usage).toContain('BOUNCER_USAGE_EVENT_OUTBOX_DELIVERED_RETENTION_DAYS = 1;');
    expect(usage).toContain('BOUNCER_USAGE_EVENT_OUTBOX_FAILED_RETENTION_DAYS = 7;');

    const device = readSource('device-session-realtime-outbox.ts');
    expect(device).toContain('DEVICE_SESSION_REALTIME_CLOSE_DELIVERED_RETENTION_DAYS = 30;');
    expect(device).toContain('DEVICE_SESSION_REALTIME_CLOSE_FAILED_RETENTION_DAYS = 30;');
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_analytics_event_outbox_delivered_at_delivered";',
      'CREATE INDEX CONCURRENTLY "IDX_analytics_event_outbox_delivered_at_delivered" ON "analytics_event_outbox" USING btree ("delivered_at") WHERE "analytics_event_outbox"."status" = \'delivered\';',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_analytics_event_outbox_created_at_failed";',
      'CREATE INDEX CONCURRENTLY "IDX_analytics_event_outbox_created_at_failed" ON "analytics_event_outbox" USING btree ("created_at") WHERE "analytics_event_outbox"."status" = \'failed\';',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_credit_event_outbox_delivered_at_delivered";',
      'CREATE INDEX CONCURRENTLY "IDX_bouncer_credit_event_outbox_delivered_at_delivered" ON "bouncer_credit_event_outbox" USING btree ("delivered_at") WHERE "bouncer_credit_event_outbox"."status" = \'delivered\';',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_credit_event_outbox_created_at_failed";',
      'CREATE INDEX CONCURRENTLY "IDX_bouncer_credit_event_outbox_created_at_failed" ON "bouncer_credit_event_outbox" USING btree ("created_at") WHERE "bouncer_credit_event_outbox"."status" = \'failed\';',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_usage_event_outbox_delivered_at_delivered";',
      'CREATE INDEX CONCURRENTLY "IDX_bouncer_usage_event_outbox_delivered_at_delivered" ON "bouncer_usage_event_outbox" USING btree ("delivered_at") WHERE "bouncer_usage_event_outbox"."status" = \'delivered\';',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_usage_event_outbox_created_at_failed";',
      'CREATE INDEX CONCURRENTLY "IDX_bouncer_usage_event_outbox_created_at_failed" ON "bouncer_usage_event_outbox" USING btree ("created_at") WHERE "bouncer_usage_event_outbox"."status" = \'failed\';',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_device_session_realtime_closes_delivered_at_delivered";',
      'CREATE INDEX CONCURRENTLY "IDX_device_session_realtime_closes_delivered_at_delivered" ON "device_session_realtime_closes" USING btree ("delivered_at") WHERE "device_session_realtime_closes"."status" = \'delivered\';',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_device_session_realtime_closes_created_at_failed";',
      'CREATE INDEX CONCURRENTLY "IDX_device_session_realtime_closes_created_at_failed" ON "device_session_realtime_closes" USING btree ("created_at") WHERE "device_session_realtime_closes"."status" = \'failed\';',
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('bounds analytics purges with ordered literal-status subqueries', () => {
    const source = readSource('analytics-outbox.ts');
    expect(source).toContain('OUTBOX_PURGE_LIMIT = 5_000;');
    const purgeStart = source.indexOf('export async function purgeExpired');
    expect(purgeStart).toBeGreaterThanOrEqual(0);
    const purge = source.slice(purgeStart);
    expect(purge).toContain('limit = OUTBOX_PURGE_LIMIT');
    expect(purge).toContain('Math.max(1, Math.min(limit, OUTBOX_PURGE_LIMIT))');
    expect(purge).toContain(`WHERE \${analytics_event_outbox.status} = 'delivered'`);
    expect(purge).toContain(`WHERE \${analytics_event_outbox.status} = 'failed'`);
    expect(purge).toContain('ORDER BY ${analytics_event_outbox.delivered_at} ASC');
    expect(purge).toContain('ORDER BY ${analytics_event_outbox.created_at} ASC');
    expect(purge).toContain('LIMIT ${safeLimit}');
    expect(purge).not.toContain('eq(analytics_event_outbox.status');
  });

  it('uses literal status predicates in every outbox terminal purge', () => {
    const credit = readSource('bouncer-credit-event-outbox.ts');
    expect(credit).not.toContain('${bouncer_credit_event_outbox.status} = ${params.status}');
    expect(credit).toContain(
      "WHERE ${bouncer_credit_event_outbox.status} = ${sql.raw(`'${params.status}'`)}"
    );

    const usage = readSource('bouncer-usage-event-outbox.ts');
    expect(usage).toContain(`WHERE \${bouncer_usage_event_outbox.status} = 'delivered'`);
    expect(usage).toContain(`WHERE \${bouncer_usage_event_outbox.status} = 'failed'`);
    expect(usage).toContain('ORDER BY ${bouncer_usage_event_outbox.delivered_at} ASC');
    expect(usage).toContain('ORDER BY ${bouncer_usage_event_outbox.created_at} ASC');
    expect(usage).toContain('LIMIT ${limit}');

    const device = readSource('device-session-realtime-outbox.ts');
    expect(device).toContain(`WHERE \${device_session_realtime_closes.status} = 'delivered'`);
    expect(device).toContain(`WHERE \${device_session_realtime_closes.status} = 'failed'`);
    expect(device).toContain('ORDER BY ${device_session_realtime_closes.delivered_at} ASC');
    expect(device).toContain('ORDER BY ${device_session_realtime_closes.created_at} ASC');
    expect(device).toContain('LIMIT ${safeLimit}');
  });
});
