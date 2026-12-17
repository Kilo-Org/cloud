/**
 * Guards the analytics outbox retention indexes and the bounded `purgeExpired`
 * statements. Like `migration-journal.test.ts`, these checks read the schema,
 * generated migration files, and issued SQL below the database boundary, so
 * they run without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import {
  OUTBOX_DELIVERED_RETENTION_DAYS,
  OUTBOX_FAILED_RETENTION_DAYS,
  OUTBOX_PURGE_BATCH_LIMIT,
  purgeExpired,
} from './analytics-outbox';
import type { LedgerDatabase } from './operation-ledger';
import * as schema from './schema';

const MIGRATION_TAG = '0485_analytics_event_outbox_retention_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

type RecordedStatement = {
  kind: 'delete' | 'update';
  table: unknown;
  setValues: Record<string, unknown> | null;
  where: SQL | null;
  returning: boolean;
};

function indexDefinitions() {
  const config = getTableConfig(schema.analytics_event_outbox);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => (column as { name: string }).name),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function createRecordingDatabase(rowCounts: number[] = []) {
  const statements: RecordedStatement[] = [];
  let statementIndex = 0;

  const terminal = (statement: RecordedStatement) => {
    const result = { rowCount: rowCounts[statementIndex++] ?? 0, rows: [] as unknown[] };
    return {
      returning() {
        statement.returning = true;
        return Promise.resolve(Array.from({ length: 99 }, (_, index) => ({ id: `id-${index}` })));
      },
      then<TResult1 = typeof result, TResult2 = never>(
        onfulfilled?: ((value: typeof result) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ) {
        return Promise.resolve(result).then(onfulfilled, onrejected);
      },
    };
  };

  const database = {
    delete(table: unknown) {
      const statement: RecordedStatement = {
        kind: 'delete',
        table,
        setValues: null,
        where: null,
        returning: false,
      };
      statements.push(statement);
      return {
        where(condition: SQL) {
          statement.where = condition;
          return terminal(statement);
        },
      };
    },
    update(table: unknown) {
      const statement: RecordedStatement = {
        kind: 'update',
        table,
        setValues: null,
        where: null,
        returning: false,
      };
      statements.push(statement);
      return {
        set(values: Record<string, unknown>) {
          statement.setValues = values;
          return {
            where(condition: SQL) {
              statement.where = condition;
              return terminal(statement);
            },
          };
        },
      };
    },
  };

  return { database: database as unknown as LedgerDatabase, statements };
}

function queryFor(statement: RecordedStatement): WhereQuery {
  if (!statement.where) throw new Error('statement has no WHERE clause');
  return new PgDialect().sqlToQuery(statement.where) as WhereQuery;
}

describe('analytics_event_outbox retention indexes', () => {
  it('declares both concurrent partial indexes without changing existing indexes', () => {
    const indexes = indexDefinitions();

    const delivered = indexes.get('IDX_analytics_event_outbox_delivered_at');
    expect(delivered?.columns).toEqual(['delivered_at']);
    expect(delivered?.unique).toBe(false);
    expect(delivered?.concurrently).toBe(true);
    expect(delivered?.where?.params).toEqual([]);
    expect(delivered?.where?.sql).toBe('"analytics_event_outbox"."status" = \'delivered\'');

    const failed = indexes.get('IDX_analytics_event_outbox_failed_created_at');
    expect(failed?.columns).toEqual(['created_at']);
    expect(failed?.unique).toBe(false);
    expect(failed?.concurrently).toBe(true);
    expect(failed?.where?.params).toEqual([]);
    expect(failed?.where?.sql).toBe('"analytics_event_outbox"."status" = \'failed\'');

    expect(indexes.get('UQ_analytics_event_outbox_event_uuid')?.columns).toEqual(['event_uuid']);
    expect(indexes.get('IDX_analytics_event_outbox_status_next_attempt_at')?.columns).toEqual([
      'status',
      'next_attempt_at',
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

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_analytics_event_outbox_delivered_at";',
      'CREATE INDEX CONCURRENTLY "IDX_analytics_event_outbox_delivered_at" ON "analytics_event_outbox" USING btree ("delivered_at") WHERE "analytics_event_outbox"."status" = \'delivered\';',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_analytics_event_outbox_failed_created_at";',
      'CREATE INDEX CONCURRENTLY "IDX_analytics_event_outbox_failed_created_at" ON "analytics_event_outbox" USING btree ("created_at") WHERE "analytics_event_outbox"."status" = \'failed\';',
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
});

describe('purgeExpired', () => {
  it('bounds all four statements and uses rowCount without RETURNING', async () => {
    const { database, statements } = createRecordingDatabase([2, 3, 0, 4]);
    const result = await purgeExpired(database);

    expect(result).toEqual({
      outboxDeliveredPurged: 2,
      outboxFailedPurged: 3,
      expiredUnsettledLedgerSettled: 4,
    });
    expect(statements.map(statement => statement.kind)).toEqual([
      'delete',
      'delete',
      'delete',
      'update',
    ]);
    expect(statements.every(statement => !statement.returning)).toBe(true);

    const [delivered, failed, sandbox, backstop] = statements;
    if (!delivered || !failed || !sandbox || !backstop) throw new Error('missing statement');

    const deliveredQuery = queryFor(delivered);
    expect(deliveredQuery.sql).toContain('"analytics_event_outbox"."status" = \'delivered\'');
    expect(deliveredQuery.sql).toContain(
      '"analytics_event_outbox"."delivered_at" < now() - make_interval(days => $'
    );
    expect(deliveredQuery.sql).toMatch(
      /ORDER BY "analytics_event_outbox"\."delivered_at" ASC\s+LIMIT \$/
    );
    expect(deliveredQuery.sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(deliveredQuery.params).toContain(OUTBOX_DELIVERED_RETENTION_DAYS);
    expect(deliveredQuery.params.at(-1)).toBe(OUTBOX_PURGE_BATCH_LIMIT);
    expect(deliveredQuery.params).not.toContain('delivered');

    const failedQuery = queryFor(failed);
    expect(failedQuery.sql).toContain('"analytics_event_outbox"."status" = \'failed\'');
    expect(failedQuery.sql).toContain(
      '"analytics_event_outbox"."created_at" < now() - make_interval(days => $'
    );
    expect(failedQuery.sql).toMatch(
      /ORDER BY "analytics_event_outbox"\."created_at" ASC\s+LIMIT \$/
    );
    expect(failedQuery.sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(failedQuery.params).toContain(OUTBOX_FAILED_RETENTION_DAYS);
    expect(failedQuery.params.at(-1)).toBe(OUTBOX_PURGE_BATCH_LIMIT);
    expect(failedQuery.params).not.toContain('failed');

    const sandboxQuery = queryFor(sandbox);
    expect(sandboxQuery.sql).toContain('"operation_ledgers"."domain" = \'sandbox_v1\'');
    expect(sandboxQuery.sql).toMatch(/ORDER BY "operation_ledgers"\."expires_at" ASC\s+LIMIT \$/);
    expect(sandboxQuery.sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(sandboxQuery.params.at(-1)).toBe(OUTBOX_PURGE_BATCH_LIMIT);
    expect(sandboxQuery.params).not.toContain('sandbox_v1');

    const backstopQuery = queryFor(backstop);
    expect(backstopQuery.sql).toMatch(/ORDER BY "operation_ledgers"\."expires_at" ASC\s+LIMIT \$/);
    expect(backstopQuery.sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(backstopQuery.params.at(-1)).toBe(OUTBOX_PURGE_BATCH_LIMIT);
    expect(backstop.setValues?.status).toBe('failed');
  });

  it('clamps the optional batch limit to [1, OUTBOX_PURGE_BATCH_LIMIT]', async () => {
    const cases: [number | undefined, number][] = [
      [undefined, OUTBOX_PURGE_BATCH_LIMIT],
      [0, 1],
      [-10, 1],
      [1, 1],
      [25, 25],
      [OUTBOX_PURGE_BATCH_LIMIT, OUTBOX_PURGE_BATCH_LIMIT],
      [OUTBOX_PURGE_BATCH_LIMIT + 100, OUTBOX_PURGE_BATCH_LIMIT],
    ];

    for (const [limit, expected] of cases) {
      const { database, statements } = createRecordingDatabase();
      if (limit === undefined) {
        await purgeExpired(database);
      } else {
        await purgeExpired(database, limit);
      }
      expect(statements).toHaveLength(4);
      for (const statement of statements) {
        expect(queryFor(statement).params.at(-1)).toBe(expected);
      }
    }
  });
});
