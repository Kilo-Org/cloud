/**
 * Guards the concurrent partial retention indexes and bounded purge queries on
 * analytics_event_outbox and bouncer_credit_event_outbox. Like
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
import { purgeExpiredBouncerCreditEvents } from './bouncer-credit-event-outbox';
import * as schema from './schema';

const MIGRATION_TAG = '0503_outbox_retention_purge_indexes';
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

function createRecordingDatabase() {
  const dialect = new PgDialect();
  const deletes: WhereQuery[] = [];
  const db = {
    delete: () => ({
      where: (condition: SQL) => {
        deletes.push(dialect.sqlToQuery(condition) as WhereQuery);
        return { returning: async () => [] };
      },
    }),
    update: () => ({
      set: () => ({
        where: () => ({ returning: async () => [] }),
      }),
    }),
  };
  return { db, deletes };
}

describe('outbox retention purge indexes', () => {
  it('declares concurrent partial retention indexes on both outbox tables', () => {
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

  it('keeps the existing indexes on both outbox tables unchanged', () => {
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
    expect(entry.idx).toBe(503);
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
  });

  it('purges analytics rows with literal predicates and bounded ordered limits', async () => {
    const { db, deletes } = createRecordingDatabase();
    await purgeExpired(db as unknown as Parameters<typeof purgeExpired>[0]);

    expect(deletes).toHaveLength(3);
    const expected = [
      { status: 'delivered', column: 'delivered_at', days: 7 },
      { status: 'failed', column: 'created_at', days: 30 },
    ];
    for (const [index, { status, column, days }] of expected.entries()) {
      const query = deletes[index];
      if (!query) throw new Error(`missing delete ${index}`);
      expect(query.sql).toContain(`"analytics_event_outbox"."status" = '${status}'`);
      expect(query.sql).toContain(`ORDER BY "analytics_event_outbox"."${column}" ASC`);
      expect(query.sql).toMatch(/LIMIT \$\d+/);
      expect(query.params).toContain(days);
      expect(query.params).not.toContain(status);
      expect(query.params.at(-1)).toBe(OUTBOX_PURGE_LIMIT);
    }
    expect(deletes[2]?.sql).toContain(`"operation_ledgers"."domain" = 'sandbox_v1'`);
  });

  it('clamps analytics purge limits into a bounded integer range', async () => {
    const cases: [number | undefined, number][] = [
      [undefined, OUTBOX_PURGE_LIMIT],
      [Number.NaN, OUTBOX_PURGE_LIMIT],
      [Number.POSITIVE_INFINITY, OUTBOX_PURGE_LIMIT],
      [-5, 1],
      [0, 1],
      [1.9, 1],
      [42, 42],
      [OUTBOX_PURGE_LIMIT + 1, OUTBOX_PURGE_LIMIT],
    ];
    for (const [input, expectedLimit] of cases) {
      const { db, deletes } = createRecordingDatabase();
      if (input === undefined) {
        await purgeExpired(db as unknown as Parameters<typeof purgeExpired>[0]);
      } else {
        await purgeExpired(db as unknown as Parameters<typeof purgeExpired>[0], input);
      }
      expect(deletes).toHaveLength(3);
      expect(deletes[0]?.params.at(-1)).toBe(expectedLimit);
      expect(deletes[1]?.params.at(-1)).toBe(expectedLimit);
    }
  });

  it('emits literal status predicates in bouncer credit outbox purges', async () => {
    const { db, deletes } = createRecordingDatabase();
    await purgeExpiredBouncerCreditEvents(
      db as unknown as Parameters<typeof purgeExpiredBouncerCreditEvents>[0],
      25
    );

    expect(deletes).toHaveLength(2);
    const expected = [
      { status: 'delivered', column: 'delivered_at' },
      { status: 'failed', column: 'created_at' },
    ];
    for (const [index, { status, column }] of expected.entries()) {
      const query = deletes[index];
      if (!query) throw new Error(`missing delete ${index}`);
      expect(query.sql).toContain(`"bouncer_credit_event_outbox"."status" = '${status}'`);
      expect(query.sql).toContain(`ORDER BY "bouncer_credit_event_outbox"."${column}" ASC`);
      expect(query.sql).toMatch(/LIMIT \$\d+/);
      expect(query.params).not.toContain('delivered');
      expect(query.params).not.toContain('failed');
      expect(query.params.at(-1)).toBe(25);
    }
  });
});
