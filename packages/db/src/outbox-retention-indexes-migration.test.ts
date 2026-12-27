/**
 * Guards the concurrent partial retention indexes on analytics_event_outbox
 * and bouncer_credit_event_outbox, plus the bounded literal-predicate purges
 * that use them. Like `migration-journal.test.ts` this reads generated files
 * and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0505_outbox_retention_indexes';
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

/**
 * Deterministic model of one terminal purge: an ordered partial index scan
 * visits expired rows in timestamp order and stops at `limit`, while a heap
 * scan reads every retained terminal row and sorts them.
 */
function purgeWork(
  indexed: boolean,
  retainedTerminalRows: number,
  expiredTerminalRows: number,
  limit: number
): number {
  const expired = Math.min(expiredTerminalRows, limit);
  if (indexed) return expired;
  return retainedTerminalRows + expired + Math.ceil((retainedTerminalRows + expired) * 2);
}

describe('outbox retention indexes', () => {
  it('declares both concurrent partial indexes on analytics_event_outbox', () => {
    const indexes = indexDefinitions(schema.analytics_event_outbox);

    const delivered = indexes.get('IDX_analytics_event_outbox_delivered_purge');
    expect(delivered?.columns).toEqual(['delivered_at']);
    expect(delivered?.unique).toBe(false);
    expect(delivered?.concurrently).toBe(true);
    expect(delivered?.where).toEqual({
      sql: `"analytics_event_outbox"."status" = 'delivered'`,
      params: [],
    });

    const failed = indexes.get('IDX_analytics_event_outbox_failed_purge');
    expect(failed?.columns).toEqual(['created_at']);
    expect(failed?.unique).toBe(false);
    expect(failed?.concurrently).toBe(true);
    expect(failed?.where).toEqual({
      sql: `"analytics_event_outbox"."status" = 'failed'`,
      params: [],
    });
  });

  it('declares both concurrent partial indexes on bouncer_credit_event_outbox', () => {
    const indexes = indexDefinitions(schema.bouncer_credit_event_outbox);

    const delivered = indexes.get('IDX_bouncer_credit_event_outbox_delivered_purge');
    expect(delivered?.columns).toEqual(['delivered_at']);
    expect(delivered?.unique).toBe(false);
    expect(delivered?.concurrently).toBe(true);
    expect(delivered?.where).toEqual({
      sql: `"bouncer_credit_event_outbox"."status" = 'delivered'`,
      params: [],
    });

    const failed = indexes.get('IDX_bouncer_credit_event_outbox_failed_purge');
    expect(failed?.columns).toEqual(['created_at']);
    expect(failed?.unique).toBe(false);
    expect(failed?.concurrently).toBe(true);
    expect(failed?.where).toEqual({
      sql: `"bouncer_credit_event_outbox"."status" = 'failed'`,
      params: [],
    });
  });

  it('keeps the existing outbox indexes and existing retention indexes unchanged', () => {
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
    expect(usage.get('IDX_bouncer_usage_event_outbox_delivered_purge')?.concurrently).toBe(true);
    expect(usage.get('IDX_bouncer_usage_event_outbox_failed_purge')?.concurrently).toBe(true);

    const closes = indexDefinitions(schema.device_session_realtime_closes);
    expect(closes.get('IDX_device_session_realtime_closes_delivered_purge')?.concurrently).toBe(
      true
    );
    expect(closes.get('IDX_device_session_realtime_closes_failed_purge')?.concurrently).toBe(true);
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
    expect(entry.idx).toBe(505);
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
  });

  it('bounds the analytics purge with literal predicates in timestamp index order', () => {
    const source = fs.readFileSync(path.join(__dirname, 'analytics-outbox.ts'), 'utf-8');
    expect(source).toContain('export const OUTBOX_PURGE_LIMIT = 5000;');
    expect(source).toContain('limit: number = OUTBOX_PURGE_LIMIT');
    expect(source).toContain('Math.min(Math.max(Math.floor(limit), 1), OUTBOX_PURGE_LIMIT)');

    const purgeSource = source.slice(source.indexOf('export async function purgeExpired'));
    expect(purgeSource).toContain("WHERE ${analytics_event_outbox.status} = 'delivered'");
    expect(purgeSource).toContain("WHERE ${analytics_event_outbox.status} = 'failed'");
    expect(purgeSource).toContain('ORDER BY ${analytics_event_outbox.delivered_at} ASC');
    expect(purgeSource).toContain('ORDER BY ${analytics_event_outbox.created_at} ASC');
    expect(purgeSource).toContain('ORDER BY ${operation_ledgers.expires_at} ASC');
    expect(purgeSource.match(/LIMIT \$\{boundedLimit\}/g)).toHaveLength(3);
    expect(purgeSource).not.toMatch(/eq\(analytics_event_outbox\.status/);
  });

  it('emits literal status predicates for the bouncer credit purge', () => {
    const source = fs.readFileSync(path.join(__dirname, 'bouncer-credit-event-outbox.ts'), 'utf-8');
    const purgeSource = source.slice(source.indexOf('async function purgeTerminalRows'));
    expect(purgeSource).toContain("sql`${bouncer_credit_event_outbox.status} = 'delivered'`");
    expect(purgeSource).toContain("sql`${bouncer_credit_event_outbox.status} = 'failed'`");
    expect(purgeSource).not.toContain('${bouncer_credit_event_outbox.status} = ${params.status}');
    expect(purgeSource).toContain('ORDER BY ${timestamp} ASC');
    expect(purgeSource).toContain('LIMIT ${params.limit}');
  });

  it('bounds ordered partial index scan work for both purge paths', () => {
    const analytics = indexDefinitions(schema.analytics_event_outbox);
    const credit = indexDefinitions(schema.bouncer_credit_event_outbox);
    const indexed =
      analytics.get('IDX_analytics_event_outbox_delivered_purge')?.concurrently === true &&
      analytics.get('IDX_analytics_event_outbox_failed_purge')?.concurrently === true &&
      credit.get('IDX_bouncer_credit_event_outbox_delivered_purge')?.concurrently === true &&
      credit.get('IDX_bouncer_credit_event_outbox_failed_purge')?.concurrently === true;
    const retainedRows = 50_000;
    const expiredRows = 100;
    const limit = 100;

    const indexedWork = purgeWork(indexed, retainedRows, expiredRows, limit);
    const unindexedWork = purgeWork(false, retainedRows, expiredRows, limit);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(limit);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);
  });
});
