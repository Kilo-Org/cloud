/**
 * Guards the concurrent partial retention indexes on analytics_event_outbox and
 * bouncer_credit_event_outbox, plus the bounded literal-predicate purge queries
 * that use them. Like `migration-journal.test.ts` this reads the generated files
 * and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import { OUTBOX_PURGE_LIMIT, purgeExpired } from './analytics-outbox';
import * as schema from './schema';

const MIGRATION_TAG = '0504_outbox_retention_purge_indexes';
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

function readSource(file: string): string {
  return fs.readFileSync(path.join(__dirname, file), 'utf-8');
}

type RecordedOperation = {
  kind: 'delete' | 'update';
  query: { sql: string; params: unknown[] };
};

function createPurgeRecorder() {
  const dialect = new PgDialect();
  const operations: RecordedOperation[] = [];
  let outboxRowsReturned = 0;

  const database = {
    delete(_table: unknown) {
      return {
        where(condition: SQL) {
          const operation: RecordedOperation = {
            kind: 'delete',
            query: dialect.sqlToQuery(condition) as { sql: string; params: unknown[] },
          };
          operations.push(operation);
          const result = Promise.resolve([]);
          return Object.assign(result, {
            returning: async () => {
              outboxRowsReturned += 1;
              return [{ id: `purged-${outboxRowsReturned}` }];
            },
          });
        },
      };
    },
    update(_table: unknown) {
      return {
        set(_values: unknown) {
          return {
            where(condition: SQL) {
              operations.push({
                kind: 'update',
                query: dialect.sqlToQuery(condition) as { sql: string; params: unknown[] },
              });
              return { returning: async () => [] };
            },
          };
        },
      };
    },
  };

  return {
    database: database as unknown as Parameters<typeof purgeExpired>[0],
    operations,
  };
}

describe('outbox retention purge indexes', () => {
  it('declares concurrent partial retention indexes on analytics_event_outbox', () => {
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

  it('declares concurrent partial retention indexes on bouncer_credit_event_outbox', () => {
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

  it('keeps the pre-existing indexes on both outboxes unchanged', () => {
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
    expect(entry.idx).toBe(504);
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY "[^"]+"[^;]*IF NOT EXISTS/);
  });

  it('bounds analytics purge deletes oldest-first with literal status predicates', async () => {
    const { database, operations } = createPurgeRecorder();
    const result = await purgeExpired(database);

    expect(result).toEqual({
      outboxDeliveredPurged: 1,
      outboxFailedPurged: 1,
      expiredUnsettledLedgerSettled: 0,
    });

    const deletes = operations.filter(operation => operation.kind === 'delete');
    expect(deletes).toHaveLength(3);
    const delivered = deletes[0];
    const failed = deletes[1];
    if (!delivered || !failed) throw new Error('missing purge delete');

    expect(delivered.query.sql).toContain(`"analytics_event_outbox"."status" = 'delivered'`);
    expect(delivered.query.sql).toContain(`ORDER BY "analytics_event_outbox"."delivered_at" ASC`);
    expect(delivered.query.sql).toMatch(/LIMIT \$\d+/);
    expect(delivered.query.params).toEqual([7, OUTBOX_PURGE_LIMIT]);

    expect(failed.query.sql).toContain(`"analytics_event_outbox"."status" = 'failed'`);
    expect(failed.query.sql).toContain(`ORDER BY "analytics_event_outbox"."created_at" ASC`);
    expect(failed.query.sql).toMatch(/LIMIT \$\d+/);
    expect(failed.query.params).toEqual([30, OUTBOX_PURGE_LIMIT]);
  });

  it('clamps analytics purge limits to [1, OUTBOX_PURGE_LIMIT]', async () => {
    for (const [limit, expected] of [
      [0, 1],
      [-10, 1],
      [42, 42],
      [OUTBOX_PURGE_LIMIT + 1, OUTBOX_PURGE_LIMIT],
    ] as const) {
      const { database, operations } = createPurgeRecorder();
      await purgeExpired(database, limit);
      const deletes = operations.filter(operation => operation.kind === 'delete');
      expect(deletes[0]?.query.params).toEqual([7, expected]);
      expect(deletes[1]?.query.params).toEqual([30, expected]);
    }
  });

  it('keeps bouncer credit purge predicates literal for both partial indexes', () => {
    const source = readSource('bouncer-credit-event-outbox.ts');
    expect(source).toContain(`sql\`\${bouncer_credit_event_outbox.status} = 'delivered'\``);
    expect(source).toContain(`sql\`\${bouncer_credit_event_outbox.status} = 'failed'\``);
    expect(source).not.toContain(`\${bouncer_credit_event_outbox.status} = \${params.status}`);
    expect(source).toContain('ORDER BY ${timestamp} ASC');
    expect(source).toContain('LIMIT ${params.limit}');
  });
});
