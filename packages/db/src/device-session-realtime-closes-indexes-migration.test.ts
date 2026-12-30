/**
 * Guards the concurrent partial indexes added to `device_session_realtime_closes`:
 * due-row claiming, stale-claim reclaim, and terminal-row purges. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import {
  DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS,
  claimDueDeviceSessionRealtimeCloses,
  purgeTerminalDeviceSessionRealtimeCloses,
  reclaimStaleDeviceSessionRealtimeCloses,
} from './device-session-realtime-outbox';
import type { LedgerDatabase } from './operation-ledger';
import * as schema from './schema';

const MIGRATION_TAG = '0486_device_session_realtime_closes_partial_indexes';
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

describe('device_session_realtime_closes partial indexes', () => {
  it('declares all four partial indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.device_session_realtime_closes);

    const pendingDue = indexes.get('IDX_device_session_realtime_closes_pending_due');
    expect(pendingDue?.columns).toEqual([
      `coalesce("device_session_realtime_closes"."next_attempt_at", '-infinity'::timestamptz)`,
      'created_at',
      'id',
    ]);
    expect(pendingDue?.unique).toBe(false);
    expect(pendingDue?.concurrently).toBe(true);
    expect(pendingDue?.where).toEqual({
      sql: `"device_session_realtime_closes"."status" = 'pending'`,
      params: [],
    });

    const sending = indexes.get('IDX_device_session_realtime_closes_sending_claimed_at');
    expect(sending?.columns).toEqual(['claimed_at']);
    expect(sending?.unique).toBe(false);
    expect(sending?.concurrently).toBe(true);
    expect(sending?.where).toEqual({
      sql: `"device_session_realtime_closes"."status" = 'sending'`,
      params: [],
    });

    const delivered = indexes.get('IDX_device_session_realtime_closes_delivered_purge');
    expect(delivered?.columns).toEqual(['delivered_at']);
    expect(delivered?.unique).toBe(false);
    expect(delivered?.concurrently).toBe(true);
    expect(delivered?.where).toEqual({
      sql: `"device_session_realtime_closes"."status" = 'delivered'`,
      params: [],
    });

    const failed = indexes.get('IDX_device_session_realtime_closes_failed_purge');
    expect(failed?.columns).toEqual(['created_at']);
    expect(failed?.unique).toBe(false);
    expect(failed?.concurrently).toBe(true);
    expect(failed?.where).toEqual({
      sql: `"device_session_realtime_closes"."status" = 'failed'`,
      params: [],
    });
  });

  it('derives the receiver check constraint from the shared receiver tuple', () => {
    expect(schema.DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS).toBe(
      DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS
    );
    const check = getTableConfig(schema.device_session_realtime_closes).checks.find(
      candidate => candidate.name === 'device_session_realtime_closes_receiver_check'
    );
    expect(check).toBeDefined();
    if (!check) throw new Error('missing receiver check constraint');
    const query = new PgDialect().sqlToQuery(check.value);
    expect(query.sql).toBe(
      `"device_session_realtime_closes"."receiver" IN ('session-ingest', 'event-service')`
    );
    expect(query.params).toEqual([]);
  });

  it('keeps the status and check constraints unchanged', () => {
    const indexes = indexDefinitions(schema.device_session_realtime_closes);
    expect(indexes.get('UQ_device_session_realtime_closes_pending_close')).toEqual({
      columns: [
        'receiver',
        'kilo_user_id',
        `coalesce("device_session_realtime_closes"."device_session_id", '00000000-0000-0000-0000-000000000000'::uuid)`,
      ],
      unique: true,
      concurrently: true,
      where: {
        sql: `"device_session_realtime_closes"."status" = 'pending'`,
        params: [],
      },
    });
    expect(indexes.get('UQ_device_session_realtime_closes_active_close')).toBeUndefined();
    expect(indexes.get('IDX_device_session_realtime_closes_status_next_attempt_at')).toEqual({
      columns: ['status', 'next_attempt_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });

    const checks = getTableConfig(schema.device_session_realtime_closes).checks.map(
      check => check.name
    );
    expect(checks).toEqual([
      'device_session_realtime_closes_receiver_check',
      'device_session_realtime_closes_status_check',
    ]);
  });

  it('links the generated snapshot to the previous migration and preserves table shape', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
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
      Object.keys(
        currentSnapshot.tables['public.device_session_realtime_closes']?.indexes ?? {}
      ).sort()
    ).toEqual([
      'IDX_device_session_realtime_closes_delivered_purge',
      'IDX_device_session_realtime_closes_failed_purge',
      'IDX_device_session_realtime_closes_pending_due',
      'IDX_device_session_realtime_closes_sending_claimed_at',
      'IDX_device_session_realtime_closes_status_next_attempt_at',
      'UQ_device_session_realtime_closes_active_close',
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
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_device_session_realtime_closes_pending_due";',
      `CREATE INDEX CONCURRENTLY "IDX_device_session_realtime_closes_pending_due" ON "device_session_realtime_closes" USING btree (coalesce("next_attempt_at", '-infinity'::timestamptz),"created_at","id") WHERE "device_session_realtime_closes"."status" = 'pending';`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_device_session_realtime_closes_sending_claimed_at";',
      `CREATE INDEX CONCURRENTLY "IDX_device_session_realtime_closes_sending_claimed_at" ON "device_session_realtime_closes" USING btree ("claimed_at") WHERE "device_session_realtime_closes"."status" = 'sending';`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_device_session_realtime_closes_delivered_purge";',
      `CREATE INDEX CONCURRENTLY "IDX_device_session_realtime_closes_delivered_purge" ON "device_session_realtime_closes" USING btree ("delivered_at") WHERE "device_session_realtime_closes"."status" = 'delivered';`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_device_session_realtime_closes_failed_purge";',
      `CREATE INDEX CONCURRENTLY "IDX_device_session_realtime_closes_failed_purge" ON "device_session_realtime_closes" USING btree ("created_at") WHERE "device_session_realtime_closes"."status" = 'failed';`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    // Strip the allowed concurrent forms; any remaining CREATE/DROP INDEX is a
    // blocking build, and no ALTER TABLE may touch the table.
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
  });

  it('matches the index keys and predicates to the outbox query predicates', async () => {
    const dialect = new PgDialect();
    const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim().toLowerCase();

    function createFakeDatabase() {
      const whereClauses: { operation: 'update' | 'delete'; where: SQL }[] = [];
      let returningCalls = 0;
      const makeChain = (operation: 'update' | 'delete') => {
        let where: SQL | undefined;
        const finalize = () => {
          if (!where) throw new Error('missing where clause');
          whereClauses.push({ operation, where });
        };
        const chain = {
          set() {
            return chain;
          },
          where(condition: SQL) {
            where = condition;
            return chain;
          },
          returning() {
            returningCalls++;
            finalize();
            return Promise.resolve([]);
          },
          then<TResult1 = { rowCount: number | null }, TResult2 = never>(
            onfulfilled?:
              | ((value: { rowCount: number | null }) => TResult1 | PromiseLike<TResult1>)
              | null,
            onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
          ) {
            finalize();
            return Promise.resolve({ rowCount: 0 }).then(onfulfilled, onrejected);
          },
        };
        return chain;
      };
      const db = {
        update: () => makeChain('update'),
        delete: () => makeChain('delete'),
      };
      return {
        db: db as unknown as LedgerDatabase,
        whereClauses,
        get returningCalls() {
          return returningCalls;
        },
      };
    }

    const claimFake = createFakeDatabase();
    await claimDueDeviceSessionRealtimeCloses(claimFake.db, 10);
    expect(claimFake.whereClauses).toHaveLength(1);
    const claimSql = normalize(dialect.sqlToQuery(claimFake.whereClauses[0]!.where).sql);
    expect(claimSql).toContain(`"device_session_realtime_closes"."status" = 'pending'`);
    expect(claimSql).toContain(
      `coalesce("device_session_realtime_closes"."next_attempt_at", '-infinity'::timestamptz) <= now()`
    );
    expect(claimSql).toContain(
      `order by coalesce("device_session_realtime_closes"."next_attempt_at", '-infinity'::timestamptz) asc, "device_session_realtime_closes"."created_at" asc, "device_session_realtime_closes"."id" asc`
    );

    const reclaimFake = createFakeDatabase();
    await reclaimStaleDeviceSessionRealtimeCloses(reclaimFake.db);
    expect(reclaimFake.whereClauses.map(call => call.operation)).toEqual(['update', 'delete']);
    const reclaimUpdateSql = normalize(dialect.sqlToQuery(reclaimFake.whereClauses[0]!.where).sql);
    expect(reclaimUpdateSql).toContain(`"device_session_realtime_closes"."status" = 'sending'`);
    expect(reclaimUpdateSql).toContain(
      `"device_session_realtime_closes"."claimed_at" <= now() - ($1 * interval '1 millisecond')`
    );
    expect(reclaimUpdateSql).toContain(
      `order by "device_session_realtime_closes"."created_at" desc, "device_session_realtime_closes"."id" desc`
    );
    const reclaimDeleteSql = normalize(dialect.sqlToQuery(reclaimFake.whereClauses[1]!.where).sql);
    expect(reclaimDeleteSql).toContain(
      `"device_session_realtime_closes"."claimed_at" <= now() - ($1 * interval '1 millisecond')`
    );

    const purgeFake = createFakeDatabase();
    const returningBeforePurge = purgeFake.returningCalls;
    await purgeTerminalDeviceSessionRealtimeCloses(purgeFake.db, 100);
    expect(purgeFake.returningCalls).toBe(returningBeforePurge);
    expect(purgeFake.whereClauses.map(call => call.operation)).toEqual(['delete', 'delete']);
    const failedPurgeSql = normalize(dialect.sqlToQuery(purgeFake.whereClauses[0]!.where).sql);
    expect(failedPurgeSql).toContain(`"device_session_realtime_closes"."status" = 'failed'`);
    expect(failedPurgeSql).toContain(
      `"device_session_realtime_closes"."created_at" < now() - make_interval(days => $`
    );
    expect(failedPurgeSql).toContain(`order by "device_session_realtime_closes"."created_at" asc`);
    const deliveredPurgeSql = normalize(dialect.sqlToQuery(purgeFake.whereClauses[1]!.where).sql);
    expect(deliveredPurgeSql).toContain(`"device_session_realtime_closes"."status" = 'delivered'`);
    expect(deliveredPurgeSql).toContain(
      `"device_session_realtime_closes"."delivered_at" < now() - make_interval(days => $`
    );
    expect(deliveredPurgeSql).toContain(
      `order by "device_session_realtime_closes"."delivered_at" asc`
    );
  });
});

const LOOKUP_MIGRATION_TAG = '0494_device_session_realtime_closes_lookup_indexes';
const LOOKUP_MIGRATION_FILE = `${LOOKUP_MIGRATION_TAG}.sql`;
const KILO_USER_INDEX = 'IDX_device_session_realtime_closes_kilo_user_id';
const DEVICE_SESSION_LATEST_INDEX = 'IDX_device_session_realtime_closes_device_session_latest';

type ColumnIndexConfig = { order?: string; nulls?: string };

function lookupIndexDefinitions(table: PgTable) {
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
            const indexConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
            return {
              name: typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql,
              order: indexConfig?.order ?? 'asc',
              nulls: indexConfig?.nulls ?? 'last',
            };
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? dialect.sqlToQuery(where) : null,
        },
      ];
    })
  );
}

const PENDING_CLOSE_MIGRATION_TAG = '0550_device_session_realtime_closes_pending_unique_index';
const PENDING_CLOSE_MIGRATION_FILE = `${PENDING_CLOSE_MIGRATION_TAG}.sql`;
const PENDING_CLOSE_INDEX = 'UQ_device_session_realtime_closes_pending_close';
const ACTIVE_CLOSE_INDEX = 'UQ_device_session_realtime_closes_active_close';

describe('device_session_realtime_closes pending close unique index', () => {
  it('creates the pending close index concurrently before dropping the active close index', () => {
    const sql = fs.readFileSync(
      path.join(__dirname, 'migrations', PENDING_CLOSE_MIGRATION_FILE),
      'utf-8'
    );
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${PENDING_CLOSE_INDEX}";`,
      `CREATE UNIQUE INDEX CONCURRENTLY "${PENDING_CLOSE_INDEX}" ON "device_session_realtime_closes" USING btree ("receiver","kilo_user_id",coalesce("device_session_id", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "device_session_realtime_closes"."status" = 'pending';`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ACTIVE_CLOSE_INDEX}";`,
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
    expect(sql).not.toMatch(/IF NOT EXISTS/);
  });

  it('links the pending close snapshot to the previous migration', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === PENDING_CLOSE_MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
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
    const indexes = currentSnapshot.tables['public.device_session_realtime_closes']?.indexes ?? {};
    expect(indexes[PENDING_CLOSE_INDEX]).toMatchObject({
      name: PENDING_CLOSE_INDEX,
      isUnique: true,
      concurrently: true,
      where: `"device_session_realtime_closes"."status" = 'pending'`,
    });
    expect(indexes[ACTIVE_CLOSE_INDEX]).toBeUndefined();
  });
});

describe('device_session_realtime_closes lookup indexes', () => {
  it('declares concurrent user erasure and latest-status indexes in the schema', () => {
    const indexes = lookupIndexDefinitions(schema.device_session_realtime_closes);

    expect(indexes.get(KILO_USER_INDEX)).toEqual({
      columns: [{ name: 'kilo_user_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });

    expect(indexes.get(DEVICE_SESSION_LATEST_INDEX)).toEqual({
      columns: [
        { name: 'device_session_id', order: 'asc', nulls: 'last' },
        { name: 'receiver', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
        { name: 'id', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"device_session_realtime_closes"."device_session_id" IS NOT NULL`,
        params: [],
      },
    });
  });

  it('breaks out both retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = fs.readFileSync(path.join(__dirname, 'migrations', LOOKUP_MIGRATION_FILE), 'utf-8');
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${KILO_USER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${KILO_USER_INDEX}" ON "device_session_realtime_closes" USING btree ("kilo_user_id");`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${DEVICE_SESSION_LATEST_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${DEVICE_SESSION_LATEST_INDEX}" ON "device_session_realtime_closes" USING btree ("device_session_id","receiver","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "device_session_realtime_closes"."device_session_id" IS NOT NULL;`,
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
    expect(sql).not.toMatch(/IF NOT EXISTS/);
  });

  it('links the lookup snapshot to the previous migration and keeps the prior indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === LOOKUP_MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.when).toBeGreaterThan(previous.when);
    expect(previous.tag).toBe('0493_device_auth_requests_pending_ip_expires_at_index');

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
      Object.keys(
        currentSnapshot.tables['public.device_session_realtime_closes']?.indexes ?? {}
      ).sort()
    ).toEqual([
      'IDX_device_session_realtime_closes_delivered_purge',
      DEVICE_SESSION_LATEST_INDEX,
      'IDX_device_session_realtime_closes_failed_purge',
      KILO_USER_INDEX,
      'IDX_device_session_realtime_closes_pending_due',
      'IDX_device_session_realtime_closes_sending_claimed_at',
      'IDX_device_session_realtime_closes_status_next_attempt_at',
      'UQ_device_session_realtime_closes_active_close',
    ]);
  });
});
