/**
 * Guards the concurrent partial retention indexes on analytics_event_outbox and
 * bouncer_credit_event_outbox and the bounded literal-predicate purge queries
 * that use them. Like `migration-journal.test.ts` this reads generated files
 * and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import { OUTBOX_PURGE_LIMIT, purgeExpired } from './analytics-outbox';
import { purgeExpiredBouncerCreditEvents } from './bouncer-credit-event-outbox';
import type { LedgerDatabase } from './operation-ledger';
import * as schema from './schema';

const MIGRATION_TAG = '0501_outbox_retention_purge_indexes';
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

type CapturedQuery = { table: PgTable; sql: string; params: unknown[] };

/** Builds a fake Drizzle database that records each compiled predicate. */
function createCapturingDatabase() {
  const dialect = new PgDialect();
  const captured: CapturedQuery[] = [];
  const record = (table: PgTable, predicate: unknown) => {
    const query = dialect.sqlToQuery(predicate as SQL);
    captured.push({ table, sql: query.sql, params: [...query.params] });
  };
  const database = {
    delete(table: PgTable) {
      return {
        where(predicate: unknown) {
          record(table, predicate);
          return { returning: async () => [] };
        },
      };
    },
    update(table: PgTable) {
      return {
        set() {
          return {
            where(predicate: unknown) {
              record(table, predicate);
              return { returning: async () => [] };
            },
          };
        },
      };
    },
  };
  return { database: database as unknown as LedgerDatabase, captured };
}

describe('outbox retention purge indexes', () => {
  it('declares both partial retention indexes as concurrent in each outbox schema', () => {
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
    expect(entry.idx).toBe(501);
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
        'IDX_analytics_event_outbox_delivered_purge',
        'IDX_analytics_event_outbox_failed_purge',
      ])
    );
    expect(
      Object.keys(currentSnapshot.tables['public.bouncer_credit_event_outbox']?.indexes ?? {})
    ).toEqual(
      expect.arrayContaining([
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

  it('compiles bounded literal-predicate purge SQL for analytics_event_outbox', async () => {
    const { database, captured } = createCapturingDatabase();
    await purgeExpired(database);

    const deletes = captured.filter(query => query.table === schema.analytics_event_outbox);
    expect(deletes).toHaveLength(2);

    const delivered = deletes[0];
    expect(delivered.sql).toContain(`"status" = 'delivered'`);
    expect(delivered.sql).toContain('ORDER BY "analytics_event_outbox"."delivered_at" ASC');
    expect(delivered.sql).toContain('LIMIT $');
    expect(delivered.params).toContain(OUTBOX_PURGE_LIMIT);
    expect(delivered.params).not.toContain('delivered');

    const failed = deletes[1];
    expect(failed.sql).toContain(`"status" = 'failed'`);
    expect(failed.sql).toContain('ORDER BY "analytics_event_outbox"."created_at" ASC');
    expect(failed.sql).toContain('LIMIT $');
    expect(failed.params).toContain(OUTBOX_PURGE_LIMIT);
    expect(failed.params).not.toContain('failed');
  });

  it('clamps the analytics purge limit to the supported bounds', async () => {
    const { database, captured } = createCapturingDatabase();
    await purgeExpired(database, 0);
    expect(
      captured
        .filter(query => query.table === schema.analytics_event_outbox)
        .map(query => query.params.at(-1))
    ).toEqual([1, 1]);

    const second = createCapturingDatabase();
    await purgeExpired(second.database, OUTBOX_PURGE_LIMIT * 10);
    expect(
      second.captured
        .filter(query => query.table === schema.analytics_event_outbox)
        .map(query => query.params.at(-1))
    ).toEqual([OUTBOX_PURGE_LIMIT, OUTBOX_PURGE_LIMIT]);
  });

  it('emits literal status predicates and bounded ordering for bouncer_credit_event_outbox', async () => {
    const { database, captured } = createCapturingDatabase();
    await purgeExpiredBouncerCreditEvents(
      database as unknown as Parameters<typeof purgeExpiredBouncerCreditEvents>[0],
      250
    );

    expect(captured).toHaveLength(2);
    const delivered = captured[0];
    expect(delivered.sql).toContain(`"status" = 'delivered'`);
    expect(delivered.sql).toContain('ORDER BY "bouncer_credit_event_outbox"."delivered_at" ASC');
    expect(delivered.sql).toContain('LIMIT $');
    expect(delivered.params).toContain(250);
    expect(delivered.params).not.toContain('delivered');

    const failed = captured[1];
    expect(failed.sql).toContain(`"status" = 'failed'`);
    expect(failed.sql).toContain('ORDER BY "bouncer_credit_event_outbox"."created_at" ASC');
    expect(failed.sql).toContain('LIMIT $');
    expect(failed.params).toContain(250);
    expect(failed.params).not.toContain('failed');
  });
});
