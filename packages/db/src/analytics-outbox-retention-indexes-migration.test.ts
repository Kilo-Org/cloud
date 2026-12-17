/**
 * Guards the concurrent partial retention indexes on analytics_event_outbox and
 * the bounded, row-count-only purgeExpired queries. Like
 * `migration-journal.test.ts` this runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import { OUTBOX_PURGE_LIMIT, purgeExpired } from './analytics-outbox';
import type { LedgerDatabase } from './operation-ledger';
import * as schema from './schema';

const MIGRATION_TAG = '0493_analytics_event_outbox_retention_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

type CapturedStatement = { kind: 'delete' | 'update'; where: WhereQuery };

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

function createFakeDatabase(rowCounts: number[]) {
  const dialect = new PgDialect();
  const statements: CapturedStatement[] = [];
  let call = 0;
  const execute = (kind: CapturedStatement['kind'], where: SQL) => {
    statements.push({ kind, where: dialect.sqlToQuery(where) as WhereQuery });
    return Promise.resolve({ rowCount: rowCounts[call++] ?? 0 });
  };
  const db = {
    delete() {
      return {
        where(where: SQL) {
          return execute('delete', where);
        },
        returning() {
          throw new Error('purgeExpired must use rowCount, not returning()');
        },
      };
    },
    update() {
      return {
        set() {
          return {
            where(where: SQL) {
              return execute('update', where);
            },
            returning() {
              throw new Error('purgeExpired must use rowCount, not returning()');
            },
          };
        },
      };
    },
  };
  return { db: db as unknown as LedgerDatabase, statements };
}

function statementLimit(statement: CapturedStatement): unknown {
  const match = /LIMIT \$(\d+)/.exec(statement.where.sql);
  if (!match) return null;
  const paramIndex = Number(match[1]) - 1;
  return statement.where.params[paramIndex];
}

describe('analytics_event_outbox retention indexes', () => {
  it('declares both partial retention indexes as concurrent in the schema', () => {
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

  it('keeps the existing indexes unchanged', () => {
    const indexes = indexDefinitions(schema.analytics_event_outbox);

    expect(indexes.get('UQ_analytics_event_outbox_event_uuid')).toEqual({
      columns: ['event_uuid'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_analytics_event_outbox_status_next_attempt_at')).toEqual({
      columns: ['status', 'next_attempt_at'],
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
    expect(entry.idx).toBe(493);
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
      currentSnapshot.tables['public.analytics_event_outbox']?.indexes ?? {}
    );
    expect(outboxIndexes).toEqual(
      expect.arrayContaining([
        'UQ_analytics_event_outbox_event_uuid',
        'IDX_analytics_event_outbox_status_next_attempt_at',
        'IDX_analytics_event_outbox_delivered_purge',
        'IDX_analytics_event_outbox_failed_purge',
      ])
    );
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');
    expect(latest.tag).toBe(MIGRATION_TAG);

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

  it('bounds all four purge statements and reads rowCount without returning ids', async () => {
    const { db, statements } = createFakeDatabase([2, 3, 0, 4]);

    const result = await purgeExpired(db);

    expect(result).toEqual({
      outboxDeliveredPurged: 2,
      outboxFailedPurged: 3,
      expiredUnsettledLedgerSettled: 4,
    });
    expect(statements).toHaveLength(4);
    for (const statement of statements) {
      expect(statement.where.sql).toMatch(/FOR UPDATE SKIP LOCKED/);
      expect(statementLimit(statement)).toBe(OUTBOX_PURGE_LIMIT);
    }

    const [delivered, failed, receipts, backstop] = statements;
    if (!delivered || !failed || !receipts || !backstop) throw new Error('missing statement');
    expect(delivered.kind).toBe('delete');
    expect(delivered.where.sql).toContain(`"analytics_event_outbox"."status" = 'delivered'`);
    expect(delivered.where.sql).toContain('ORDER BY "analytics_event_outbox"."delivered_at" ASC');

    expect(failed.kind).toBe('delete');
    expect(failed.where.sql).toContain(`"analytics_event_outbox"."status" = 'failed'`);
    expect(failed.where.sql).toContain('ORDER BY "analytics_event_outbox"."created_at" ASC');

    expect(receipts.kind).toBe('delete');
    expect(receipts.where.sql).toContain(`"operation_ledgers"."domain" = 'sandbox_v1'`);
    expect(receipts.where.sql).toContain('"operation_ledgers"."lease_expires_at" < now()');

    expect(backstop.kind).toBe('update');
    expect(backstop.where.sql).toContain(`"operation_ledgers"."domain" <> 'sandbox_v1'`);
    expect(backstop.where.sql).toContain(
      `"operation_ledgers"."intent" IN ('delete_workspace_session', 'delete_managed_personal_session')`
    );
    expect(backstop.where.sql).toContain('"operation_ledgers"."organization_id" IS NULL');
  });

  it('clamps finite purge limits and defaults non-finite limits', async () => {
    const cases: [number, number][] = [
      [0, 1],
      [-10, 1],
      [1, 1],
      [250, 250],
      [OUTBOX_PURGE_LIMIT, OUTBOX_PURGE_LIMIT],
      [OUTBOX_PURGE_LIMIT + 1, OUTBOX_PURGE_LIMIT],
      [Number.POSITIVE_INFINITY, OUTBOX_PURGE_LIMIT],
      [Number.NEGATIVE_INFINITY, OUTBOX_PURGE_LIMIT],
      [Number.NaN, OUTBOX_PURGE_LIMIT],
    ];

    for (const [input, expected] of cases) {
      const { db, statements } = createFakeDatabase([0, 0, 0, 0]);
      await purgeExpired(db, input);
      expect(statements).toHaveLength(4);
      for (const statement of statements) {
        expect(statementLimit(statement)).toBe(expected);
      }
    }
  });
});
