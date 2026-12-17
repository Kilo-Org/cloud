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

function readOutboxSource(): string {
  return fs.readFileSync(path.join(__dirname, 'device-session-realtime-outbox.ts'), 'utf-8');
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

  it('keeps the existing indexes and check constraints unchanged', () => {
    const indexes = indexDefinitions(schema.device_session_realtime_closes);
    expect(indexes.get('UQ_device_session_realtime_closes_active_close')).toEqual({
      columns: [
        'receiver',
        'kilo_user_id',
        `coalesce("device_session_realtime_closes"."device_session_id", '00000000-0000-0000-0000-000000000000'::uuid)`,
      ],
      unique: true,
      concurrently: undefined,
      where: {
        sql: `"device_session_realtime_closes"."status" IN ('pending', 'sending')`,
        params: [],
      },
    });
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
      Object.keys(currentSnapshot.tables['public.device_session_realtime_closes']?.indexes ?? {})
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

  it('matches the index keys and predicates to the outbox query predicates', () => {
    const outbox = readOutboxSource();
    expect(outbox).toContain(
      `WHERE \${device_session_realtime_closes.status} = 'pending'
        AND coalesce(\${device_session_realtime_closes.next_attempt_at}, '-infinity'::timestamptz) <= now()
      ORDER BY \${device_session_realtime_closes.created_at} ASC, \${device_session_realtime_closes.id} ASC`
    );
    expect(outbox).toContain(`eq(device_session_realtime_closes.status, 'sending')`);
    expect(outbox).toContain(
      'sql`${device_session_realtime_closes.claimed_at} <= ${staleBefore}::timestamptz`'
    );
    expect(outbox).toContain(
      `WHERE \${device_session_realtime_closes.status} = 'delivered'
          AND \${device_session_realtime_closes.delivered_at} < now() - make_interval(days => \${DEVICE_SESSION_REALTIME_CLOSE_DELIVERED_RETENTION_DAYS})
        ORDER BY \${device_session_realtime_closes.delivered_at} ASC`
    );
    expect(outbox).toContain(
      `WHERE \${device_session_realtime_closes.status} = 'failed'
          AND \${device_session_realtime_closes.created_at} < now() - make_interval(days => \${DEVICE_SESSION_REALTIME_CLOSE_FAILED_RETENTION_DAYS})
        ORDER BY \${device_session_realtime_closes.created_at} ASC`
    );
  });
});
