/**
 * Guards the concurrent partial retention indexes on analytics_event_outbox and
 * bouncer_credit_event_outbox, plus the bounded literal-predicate purge
 * queries. Like `migration-journal.test.ts` this reads generated files and
 * schema definitions and compiles query predicates, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';
import { OUTBOX_PURGE_LIMIT, purgeExpired } from './analytics-outbox';
import { purgeExpiredBouncerCreditEvents } from './bouncer-credit-event-outbox';

const MIGRATION_TAG = '0500_outbox_retention_purge_indexes';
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
 * Deterministic model of a terminal retention purge: an ordered index scan
 * visits expired entries in timestamp order and stops at `limit`, while a heap
 * scan must read every retained terminal row and sort them.
 */
function terminalPurgeWork(
  indexed: boolean,
  retainedTerminalRows: number,
  expiredTerminalRows: number,
  limit: number
): number {
  const expired = Math.min(expiredTerminalRows, limit);
  if (indexed) return expired;
  return retainedTerminalRows + expired + Math.ceil((retainedTerminalRows + expired) * 2);
}

type CompiledQuery = { sql: string; params: unknown[] };

function createPurgeRecorder() {
  const dialect = new PgDialect();
  const queries: CompiledQuery[] = [];
  const record = (where: SQL | undefined) => {
    if (where) queries.push(dialect.sqlToQuery(where));
  };
  const database = {
    delete() {
      return {
        where(where: SQL | undefined) {
          record(where);
          return Object.assign(Promise.resolve([]), {
            returning: async () => [],
          });
        },
      };
    },
    update() {
      return {
        set() {
          return {
            where(where: SQL | undefined) {
              record(where);
              return { returning: async () => [] };
            },
          };
        },
      };
    },
  };
  return { database, queries };
}

async function compileAnalyticsPurge(limit?: number): Promise<CompiledQuery[]> {
  const recorder = createPurgeRecorder();
  const database = recorder.database as unknown as Parameters<typeof purgeExpired>[0];
  await purgeExpired(database, limit);
  return recorder.queries;
}

describe('outbox retention purge indexes', () => {
  it('declares both partial retention indexes as concurrent in the schema', () => {
    const analyticsIndexes = indexDefinitions(schema.analytics_event_outbox);
    expect(analyticsIndexes.get('IDX_analytics_event_outbox_delivered_purge')).toEqual({
      columns: ['delivered_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"analytics_event_outbox"."status" = 'delivered'`,
        params: [],
      },
    });
    expect(analyticsIndexes.get('IDX_analytics_event_outbox_failed_purge')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"analytics_event_outbox"."status" = 'failed'`,
        params: [],
      },
    });

    const creditIndexes = indexDefinitions(schema.bouncer_credit_event_outbox);
    expect(creditIndexes.get('IDX_bouncer_credit_event_outbox_delivered_purge')).toEqual({
      columns: ['delivered_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"bouncer_credit_event_outbox"."status" = 'delivered'`,
        params: [],
      },
    });
    expect(creditIndexes.get('IDX_bouncer_credit_event_outbox_failed_purge')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"bouncer_credit_event_outbox"."status" = 'failed'`,
        params: [],
      },
    });
  });

  it('keeps the existing indexes on both outboxes unchanged', () => {
    const analyticsIndexes = indexDefinitions(schema.analytics_event_outbox);
    expect(analyticsIndexes.get('UQ_analytics_event_outbox_event_uuid')).toEqual({
      columns: ['event_uuid'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(analyticsIndexes.get('IDX_analytics_event_outbox_status_next_attempt_at')).toEqual({
      columns: ['status', 'next_attempt_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });

    const creditIndexes = indexDefinitions(schema.bouncer_credit_event_outbox);
    expect(creditIndexes.get('UQ_bouncer_credit_event_outbox_event_id_type')).toEqual({
      columns: ['event_id', 'event_type'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(creditIndexes.get('IDX_bouncer_credit_event_outbox_status_next_attempt_at')).toEqual({
      columns: ['status', 'next_attempt_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(creditIndexes.get('IDX_bouncer_credit_event_outbox_user_id')).toEqual({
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
    expect(entry.idx).toBe(500);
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

  it('compiles bounded ordered literal-predicate purge queries for analytics_event_outbox', async () => {
    const queries = await compileAnalyticsPurge();
    const [delivered, failed] = queries;
    expect(delivered).toBeDefined();
    expect(failed).toBeDefined();
    if (!delivered || !failed) throw new Error('missing compiled purge queries');

    expect(delivered.sql).toContain(`"analytics_event_outbox"."status" = 'delivered'`);
    expect(delivered.sql).toContain('ORDER BY "analytics_event_outbox"."delivered_at" ASC');
    expect(delivered.sql).toMatch(/LIMIT \$\d+/);
    expect(delivered.params).not.toContain('delivered');
    expect(delivered.params.at(-1)).toBe(OUTBOX_PURGE_LIMIT);

    expect(failed.sql).toContain(`"analytics_event_outbox"."status" = 'failed'`);
    expect(failed.sql).toContain('ORDER BY "analytics_event_outbox"."created_at" ASC');
    expect(failed.sql).toMatch(/LIMIT \$\d+/);
    expect(failed.params).not.toContain('failed');
    expect(failed.params.at(-1)).toBe(OUTBOX_PURGE_LIMIT);

    for (const [input, expected] of [
      [0, 1],
      [-10, 1],
      [25, 25],
      [OUTBOX_PURGE_LIMIT + 1, OUTBOX_PURGE_LIMIT],
    ] as const) {
      const clamped = await compileAnalyticsPurge(input);
      expect(clamped[0]?.params.at(-1)).toBe(expected);
      expect(clamped[1]?.params.at(-1)).toBe(expected);
    }
  });

  it('compiles literal status predicates for bouncer_credit_event_outbox purge', async () => {
    const recorder = createPurgeRecorder();
    const database =
      recorder.database as unknown as Parameters<typeof purgeExpiredBouncerCreditEvents>[0];
    await purgeExpiredBouncerCreditEvents(database, 100);
    const [delivered, failed] = recorder.queries;
    expect(delivered).toBeDefined();
    expect(failed).toBeDefined();
    if (!delivered || !failed) throw new Error('missing compiled purge queries');

    expect(delivered.sql).toContain(`"bouncer_credit_event_outbox"."status" = 'delivered'`);
    expect(delivered.sql).toContain('ORDER BY "bouncer_credit_event_outbox"."delivered_at" ASC');
    expect(delivered.params).not.toContain('delivered');
    expect(failed.sql).toContain(`"bouncer_credit_event_outbox"."status" = 'failed'`);
    expect(failed.sql).toContain('ORDER BY "bouncer_credit_event_outbox"."created_at" ASC');
    expect(failed.params).not.toContain('failed');
  });

  it('bounds ordered index scan work for terminal purges', () => {
    const analyticsIndexes = indexDefinitions(schema.analytics_event_outbox);
    const creditIndexes = indexDefinitions(schema.bouncer_credit_event_outbox);

    for (const [indexes, table] of [
      [analyticsIndexes, 'analytics_event_outbox'],
      [creditIndexes, 'bouncer_credit_event_outbox'],
    ] as const) {
      const deliveredIndexed =
        indexes.get(`IDX_${table}_delivered_purge`)?.concurrently === true &&
        indexes.get(`IDX_${table}_delivered_purge`)?.where?.sql ===
          `"${table}"."status" = 'delivered'`;
      const failedIndexed =
        indexes.get(`IDX_${table}_failed_purge`)?.concurrently === true &&
        indexes.get(`IDX_${table}_failed_purge`)?.where?.sql ===
          `"${table}"."status" = 'failed'`;
      expect(deliveredIndexed).toBe(true);
      expect(failedIndexed).toBe(true);

      const retainedRows = 50_000;
      const expiredRows = 100;
      const limit = 100;
      const indexedWork = terminalPurgeWork(
        deliveredIndexed && failedIndexed,
        retainedRows,
        expiredRows,
        limit
      );
      const unindexedWork = terminalPurgeWork(false, retainedRows, expiredRows, limit);
      expect(indexedWork).toBe(limit);
      expect(indexedWork).toBeLessThan(unindexedWork / 100);
    }
  });
});
