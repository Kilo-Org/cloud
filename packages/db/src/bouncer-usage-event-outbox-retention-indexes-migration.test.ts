/**
 * Guards the concurrent partial retention indexes on bouncer_usage_event_outbox.
 * Like `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import {
  BOUNCER_USAGE_EVENT_OUTBOX_DELIVERED_RETENTION_DAYS,
  BOUNCER_USAGE_EVENT_OUTBOX_FAILED_RETENTION_DAYS,
  purgeExpiredBouncerUsageEvents,
  type BouncerUsageEventOutboxDatabase,
} from './bouncer-usage-event-outbox';
import * as schema from './schema';

const MIGRATION_TAG = '0491_bouncer_usage_event_outbox_retention_indexes';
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

function recordingPurgeDb(rowCounts: (number | null)[]) {
  const dialect = new PgDialect();
  const deletes: WhereQuery[] = [];
  let returningCalls = 0;
  let rowCountIndex = 0;

  const db = {
    delete: () => ({
      where(condition: SQL) {
        const query = dialect.sqlToQuery(condition);
        deletes.push({ sql: query.sql, params: query.params });
        const rowCount = rowCounts[rowCountIndex++] ?? null;
        return {
          returning() {
            returningCalls++;
            return Promise.resolve([]);
          },
          then<TResult1 = { rowCount: number | null }, TResult2 = never>(
            onfulfilled?:
              | ((value: { rowCount: number | null }) => TResult1 | PromiseLike<TResult1>)
              | null,
            onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
          ) {
            return Promise.resolve({ rowCount }).then(onfulfilled, onrejected);
          },
        };
      },
    }),
  };

  return {
    db: db as unknown as BouncerUsageEventOutboxDatabase,
    deletes,
    get returningCalls() {
      return returningCalls;
    },
  };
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

describe('bouncer_usage_event_outbox retention indexes', () => {
  it('declares both partial retention indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.bouncer_usage_event_outbox);

    const delivered = indexes.get('IDX_bouncer_usage_event_outbox_delivered_purge');
    expect(delivered?.columns).toEqual(['delivered_at']);
    expect(delivered?.unique).toBe(false);
    expect(delivered?.concurrently).toBe(true);
    expect(delivered?.where).toEqual({
      sql: `"bouncer_usage_event_outbox"."status" = 'delivered'`,
      params: [],
    });

    const failed = indexes.get('IDX_bouncer_usage_event_outbox_failed_purge');
    expect(failed?.columns).toEqual(['created_at']);
    expect(failed?.unique).toBe(false);
    expect(failed?.concurrently).toBe(true);
    expect(failed?.where).toEqual({
      sql: `"bouncer_usage_event_outbox"."status" = 'failed'`,
      params: [],
    });
  });

  it('keeps the existing indexes unchanged', () => {
    const indexes = indexDefinitions(schema.bouncer_usage_event_outbox);

    expect(indexes.get('UQ_bouncer_usage_event_outbox_request_id')).toEqual({
      columns: ['request_id'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_bouncer_usage_event_outbox_status_next_attempt_at')).toEqual({
      columns: ['status', 'next_attempt_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_bouncer_usage_event_outbox_user_id')).toEqual({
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
    expect(entry.idx).toBe(491);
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
    const outboxIndexes = Object.keys(
      currentSnapshot.tables['public.bouncer_usage_event_outbox']?.indexes ?? {}
    );
    expect(outboxIndexes).toEqual(
      expect.arrayContaining([
        'UQ_bouncer_usage_event_outbox_request_id',
        'IDX_bouncer_usage_event_outbox_status_next_attempt_at',
        'IDX_bouncer_usage_event_outbox_user_id',
        'IDX_bouncer_usage_event_outbox_delivered_purge',
        'IDX_bouncer_usage_event_outbox_failed_purge',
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_usage_event_outbox_delivered_purge";',
      `CREATE INDEX CONCURRENTLY "IDX_bouncer_usage_event_outbox_delivered_purge" ON "bouncer_usage_event_outbox" USING btree ("delivered_at") WHERE "bouncer_usage_event_outbox"."status" = 'delivered';`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_usage_event_outbox_failed_purge";',
      `CREATE INDEX CONCURRENTLY "IDX_bouncer_usage_event_outbox_failed_purge" ON "bouncer_usage_event_outbox" USING btree ("created_at") WHERE "bouncer_usage_event_outbox"."status" = 'failed';`,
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

  it('matches the retention query predicates and bounds ordered index scan work', async () => {
    const recorder = recordingPurgeDb([5, 2]);
    await expect(purgeExpiredBouncerUsageEvents(recorder.db, 75)).resolves.toEqual({
      deliveredPurged: 5,
      failedPurged: 2,
    });
    expect(recorder.returningCalls).toBe(0);
    expect(recorder.deletes).toHaveLength(2);

    const delivered = recorder.deletes[0];
    const failed = recorder.deletes[1];
    if (!delivered || !failed) throw new Error('expected delivered and failed purge deletes');

    expect(delivered.sql).toContain(`"bouncer_usage_event_outbox"."status" = 'delivered'`);
    expect(delivered.sql).toMatch(/"bouncer_usage_event_outbox"."delivered_at" ASC/);
    expect(delivered.sql).toMatch(/LIMIT \$\d+/);
    expect(delivered.params).toContain(75);
    expect(delivered.params).toContain(BOUNCER_USAGE_EVENT_OUTBOX_DELIVERED_RETENTION_DAYS);

    expect(failed.sql).toContain(`"bouncer_usage_event_outbox"."status" = 'failed'`);
    expect(failed.sql).toMatch(/"bouncer_usage_event_outbox"."created_at" ASC/);
    expect(failed.sql).toMatch(/LIMIT \$\d+/);
    expect(failed.params).toContain(75);
    expect(failed.params).toContain(BOUNCER_USAGE_EVENT_OUTBOX_FAILED_RETENTION_DAYS);

    const indexes = indexDefinitions(schema.bouncer_usage_event_outbox);
    const deliveredIndex = indexes.get('IDX_bouncer_usage_event_outbox_delivered_purge');
    const failedIndex = indexes.get('IDX_bouncer_usage_event_outbox_failed_purge');
    const deliveredIndexed =
      deliveredIndex?.concurrently === true &&
      deliveredIndex.columns.length === 1 &&
      deliveredIndex.columns[0] === 'delivered_at' &&
      deliveredIndex.where?.sql === `"bouncer_usage_event_outbox"."status" = 'delivered'`;
    const failedIndexed =
      failedIndex?.concurrently === true &&
      failedIndex.columns.length === 1 &&
      failedIndex.columns[0] === 'created_at' &&
      failedIndex.where?.sql === `"bouncer_usage_event_outbox"."status" = 'failed'`;

    const retainedRows = 50_000;
    const expiredRows = 100;
    const limit = 100;

    const indexedWork = deliveredPurgeWork(true, retainedRows, expiredRows, limit);
    const unindexedWork = deliveredPurgeWork(false, retainedRows, expiredRows, limit);
    expect(deliveredIndexed).toBe(true);
    expect(failedIndexed).toBe(true);
    expect(indexedWork).toBe(limit);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);

    const actualWork = deliveredPurgeWork(deliveredIndexed, retainedRows, expiredRows, limit);
    expect(actualWork).toBe(limit);
    expect(actualWork).toBeLessThan(unindexedWork / 100);
  });
});
