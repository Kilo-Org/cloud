/**
 * Guards the concurrent partial indexes added to active operational rows:
 * active cloud agent runs, open container usage intervals, and sending
 * security finding notifications. Like `migration-journal.test.ts` this reads
 * the generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0487_active_partial_indexes';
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

describe('active partial indexes', () => {
  it('declares all three partial indexes as concurrent in the schema', () => {
    const runs = indexDefinitions(schema.cloud_agent_session_runs);
    const sessionActive = runs.get('IDX_cloud_agent_session_runs_session_active');
    expect(sessionActive?.columns).toEqual(['cloud_agent_session_id']);
    expect(sessionActive?.unique).toBe(false);
    expect(sessionActive?.concurrently).toBe(true);
    expect(sessionActive?.where).toEqual({
      sql: `"cloud_agent_session_runs"."terminal_at" IS NULL`,
      params: [],
    });

    const intervals = indexDefinitions(schema.container_usage_interval);
    const openActor = intervals.get('IDX_container_usage_interval_open_actor_last_seen');
    expect(openActor?.columns).toEqual(['actor_type', 'actor_id', 'last_seen_at']);
    expect(openActor?.unique).toBe(false);
    expect(openActor?.concurrently).toBe(true);
    expect(openActor?.where).toEqual({
      sql: `"container_usage_interval"."status" = 'open'`,
      params: [],
    });

    const notifications = indexDefinitions(schema.security_finding_notifications);
    const sendingClaimed = notifications.get(
      'idx_security_finding_notifications_sending_claimed_at'
    );
    expect(sendingClaimed?.columns).toEqual(['claimed_at']);
    expect(sendingClaimed?.unique).toBe(false);
    expect(sendingClaimed?.concurrently).toBe(true);
    expect(sendingClaimed?.where).toEqual({
      sql: `"security_finding_notifications"."status" = 'sending'`,
      params: [],
    });
  });

  it('keeps the existing indexes and check constraints unchanged', () => {
    const runs = indexDefinitions(schema.cloud_agent_session_runs);
    expect(runs.get('IDX_cloud_agent_session_runs_open')).toEqual({
      columns: [
        'cloud_agent_session_id',
        `"cloud_agent_session_runs"."queued_at" DESC NULLS LAST`,
        'message_id',
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"cloud_agent_session_runs"."status" IN ('queued', 'accepted')`,
        params: [],
      },
    });

    const intervals = indexDefinitions(schema.container_usage_interval);
    expect(intervals.get('IDX_container_usage_interval_sweep')).toEqual({
      columns: ['status', 'last_seen_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(intervals.get('UQ_container_usage_interval_single_open')).toEqual({
      columns: ['service', 'instance_id'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: `"container_usage_interval"."status" = 'open'`,
        params: [],
      },
    });

    const notifications = indexDefinitions(schema.security_finding_notifications);
    expect(notifications.get('idx_security_finding_notifications_pending')).toEqual({
      columns: ['next_attempt_at', 'created_at', 'id'],
      unique: false,
      concurrently: undefined,
      where: {
        sql: `"security_finding_notifications"."status" = 'pending'`,
        params: [],
      },
    });

    const checks = getTableConfig(schema.security_finding_notifications).checks.map(
      check => check.name
    );
    expect(checks).toEqual([
      'security_finding_notifications_kind_check',
      'security_finding_notifications_status_check',
      'security_finding_notifications_attempt_count_check',
      'security_finding_notifications_claimed_at_check',
      'security_finding_notifications_sent_at_check',
      'security_finding_notifications_error_message_length_check',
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
      Object.keys(currentSnapshot.tables['public.cloud_agent_session_runs']?.indexes ?? {})
    ).toContain('IDX_cloud_agent_session_runs_session_active');
    expect(
      Object.keys(currentSnapshot.tables['public.container_usage_interval']?.indexes ?? {})
    ).toContain('IDX_container_usage_interval_open_actor_last_seen');
    expect(
      Object.keys(currentSnapshot.tables['public.security_finding_notifications']?.indexes ?? {})
    ).toContain('idx_security_finding_notifications_sending_claimed_at');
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_session_runs_session_active";',
      `CREATE INDEX CONCURRENTLY "IDX_cloud_agent_session_runs_session_active" ON "cloud_agent_session_runs" USING btree ("cloud_agent_session_id") WHERE "cloud_agent_session_runs"."terminal_at" IS NULL;`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_container_usage_interval_open_actor_last_seen";',
      `CREATE INDEX CONCURRENTLY "IDX_container_usage_interval_open_actor_last_seen" ON "container_usage_interval" USING btree ("actor_type","actor_id","last_seen_at") WHERE "container_usage_interval"."status" = 'open';`,
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_security_finding_notifications_sending_claimed_at";',
      `CREATE INDEX CONCURRENTLY "idx_security_finding_notifications_sending_claimed_at" ON "security_finding_notifications" USING btree ("claimed_at") WHERE "security_finding_notifications"."status" = 'sending';`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    // Strip the allowed concurrent forms; any remaining CREATE/DROP INDEX is a
    // blocking build, and no ALTER TABLE may touch the tables.
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
  });
});
