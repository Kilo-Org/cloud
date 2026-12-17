/**
 * Guards the bounded, index-backed analytics outbox retention maintenance:
 * partial concurrent indexes on `analytics_event_outbox`, the retry-safe
 * concurrent migration, and the SQL shape/limit clamping of `purgeExpired`.
 * Like `migration-journal.test.ts` this reads generated files and compiles SQL
 * without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import type { LedgerDatabase } from './operation-ledger';
import { OUTBOX_PURGE_LIMIT, purgeExpired } from './analytics-outbox';
import * as schema from './schema';

const MIGRATION_TAG = '0489_analytics_event_outbox_retention_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const DELIVERED_INDEX = 'IDX_analytics_event_outbox_delivered_purge';
const FAILED_INDEX = 'IDX_analytics_event_outbox_failed_purge';

type CapturedQuery = {
  kind: 'delete' | 'update';
  table: string;
  sql: string;
  params: unknown[];
  set?: Record<string, unknown>;
};

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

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
          concurrently: index.config.concurrently ?? false,
          where: where ? dialect.sqlToQuery(where) : null,
        },
      ];
    })
  );
}

function createFakeDatabase(rowCounts: (number | null)[]) {
  const dialect = new PgDialect();
  const queries: CapturedQuery[] = [];
  let cursor = 0;
  const nextResult = () => {
    const rowCount = rowCounts[cursor] ?? 0;
    cursor += 1;
    return Promise.resolve({ rowCount });
  };
  const capture = (kind: CapturedQuery['kind'], table: PgTable, condition: SQL) => {
    const compiled = dialect.sqlToQuery(condition);
    queries.push({
      kind,
      table: getTableConfig(table).name,
      sql: compiled.sql,
      params: compiled.params,
    });
    return queries[queries.length - 1];
  };
  const database = {
    delete(table: PgTable) {
      return {
        where(condition: SQL) {
          capture('delete', table, condition);
          return nextResult();
        },
      };
    },
    update(table: PgTable) {
      return {
        set(values: Record<string, unknown>) {
          return {
            where(condition: SQL) {
              const query = capture('update', table, condition);
              if (query) query.set = values;
              return nextResult();
            },
          };
        },
      };
    },
  };
  return { database: database as unknown as LedgerDatabase, queries };
}

describe('analytics outbox retention indexes', () => {
  it('declares both concurrent partial retention indexes without changing existing indexes', () => {
    const indexes = indexDefinitions(schema.analytics_event_outbox);
    expect(indexes.get(DELIVERED_INDEX)).toEqual({
      columns: ['delivered_at'],
      concurrently: true,
      where: {
        sql: `"analytics_event_outbox"."status" = 'delivered'`,
        params: [],
      },
    });
    expect(indexes.get(FAILED_INDEX)).toEqual({
      columns: ['created_at'],
      concurrently: true,
      where: {
        sql: `"analytics_event_outbox"."status" = 'failed'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_analytics_event_outbox_status_next_attempt_at')).toEqual({
      columns: ['status', 'next_attempt_at'],
      concurrently: false,
      where: null,
    });
  });

  it('generates a retry-safe concurrent migration with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${DELIVERED_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${DELIVERED_INDEX}" ON "analytics_event_outbox" USING btree ("delivered_at") WHERE "analytics_event_outbox"."status" = 'delivered';`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${FAILED_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${FAILED_INDEX}" ON "analytics_event_outbox" USING btree ("created_at") WHERE "analytics_event_outbox"."status" = 'failed';`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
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
});

describe('purgeExpired', () => {
  it('bounds all four maintenance statements with LIMIT subqueries and literal partial-index predicates', async () => {
    const { database, queries } = createFakeDatabase([3, 2, 0, 4]);
    const result = await purgeExpired(database);

    expect(result).toEqual({
      outboxDeliveredPurged: 3,
      outboxFailedPurged: 2,
      expiredUnsettledLedgerSettled: 4,
    });
    expect(queries).toHaveLength(4);
    expect(queries.map(query => [query.kind, query.table])).toEqual([
      ['delete', 'analytics_event_outbox'],
      ['delete', 'analytics_event_outbox'],
      ['delete', 'operation_ledgers'],
      ['update', 'operation_ledgers'],
    ]);

    for (const query of queries) {
      expect(query.sql).toMatch(/IN \(\s*SELECT /);
      expect(query.sql).toMatch(/ORDER BY .* ASC/);
      expect(query.sql).toMatch(/\bLIMIT \$\d+\b/);
      expect(query.sql).toMatch(/FOR UPDATE SKIP LOCKED/);
      expect(query.params.at(-1)).toBe(OUTBOX_PURGE_LIMIT);
    }

    const [delivered, failed, sandboxDelete, backstop] = queries;
    if (!delivered || !failed || !sandboxDelete || !backstop) {
      throw new Error('missing captured maintenance query');
    }
    expect(delivered.sql).toContain(`"analytics_event_outbox"."status" = 'delivered'`);
    expect(delivered.sql).toContain('ORDER BY "analytics_event_outbox"."delivered_at" ASC');
    expect(failed.sql).toContain(`"analytics_event_outbox"."status" = 'failed'`);
    expect(failed.sql).toContain('ORDER BY "analytics_event_outbox"."created_at" ASC');
    expect(sandboxDelete.sql).toContain(`"operation_ledgers"."domain" = 'sandbox_v1'`);
    expect(sandboxDelete.sql).toContain('ORDER BY "operation_ledgers"."expires_at" ASC');
    expect(backstop.sql).toContain('ORDER BY "operation_ledgers"."expires_at" ASC');
    expect(backstop.set).toMatchObject({
      status: 'failed',
      outcome_code: 'expired_unsettled',
    });
  });

  it('clamps finite limits and falls back to the default for non-finite limits', async () => {
    const cases: [number | undefined, number][] = [
      [undefined, OUTBOX_PURGE_LIMIT],
      [0, 1],
      [-5, 1],
      [0.9, 1],
      [123, 123],
      [OUTBOX_PURGE_LIMIT, OUTBOX_PURGE_LIMIT],
      [OUTBOX_PURGE_LIMIT + 1, OUTBOX_PURGE_LIMIT],
      [999_999, OUTBOX_PURGE_LIMIT],
      [Number.POSITIVE_INFINITY, OUTBOX_PURGE_LIMIT],
      [Number.NaN, OUTBOX_PURGE_LIMIT],
    ];

    for (const [limit, expected] of cases) {
      const { database, queries } = createFakeDatabase([0, 0, 0, 0]);
      if (limit === undefined) {
        await purgeExpired(database);
      } else {
        await purgeExpired(database, limit);
      }
      expect(queries.map(query => query.params.at(-1))).toEqual([
        expected,
        expected,
        expected,
        expected,
      ]);
    }
  });
});
