/**
 * Guards the concurrent index added to `container_usage_interval` for the
 * sleeping workspace rate lookup and the reopened-interval check. Like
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

const MIGRATION_TAG = '0487_container_usage_interval_instance_started_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_container_usage_interval_instance_started';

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

describe('container_usage_interval instance started index', () => {
  it('declares the concurrent btree index on (instance_id, started_at DESC NULLS FIRST)', () => {
    const indexes = indexDefinitions(schema.container_usage_interval);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['instance_id', 'started_at'],
      unique: false,
      concurrently: true,
      where: null,
    });

    const target = getTableConfig(schema.container_usage_interval).indexes.find(
      candidate => candidate.config.name === INDEX_NAME
    );
    if (!target) throw new Error('missing index config');
    expect(
      target.config.columns.map(column => {
        const config = (column as { indexConfig?: { order?: string; nulls?: string } }).indexConfig;
        return { order: config?.order ?? 'asc', nulls: config?.nulls ?? 'last' };
      })
    ).toEqual([
      { order: 'asc', nulls: 'last' },
      { order: 'desc', nulls: 'first' },
    ]);
  });

  it('keeps the existing indexes and check constraints unchanged', () => {
    const indexes = indexDefinitions(schema.container_usage_interval);
    expect([...indexes.keys()]).toEqual([
      'IDX_container_usage_interval_sweep',
      'IDX_container_usage_interval_session',
      'IDX_container_usage_interval_subject_started',
      'IDX_container_usage_interval_open_subject',
      INDEX_NAME,
      'UQ_container_usage_interval_single_open',
    ]);
    expect(indexes.get('IDX_container_usage_interval_sweep')).toEqual({
      columns: ['status', 'last_seen_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_container_usage_interval_session')).toEqual({
      columns: ['session_id'],
      unique: false,
      concurrently: true,
      where: { sql: `"container_usage_interval"."session_id" IS NOT NULL`, params: [] },
    });
    expect(indexes.get('UQ_container_usage_interval_single_open')).toEqual({
      columns: ['service', 'instance_id'],
      unique: true,
      concurrently: undefined,
      where: { sql: `"container_usage_interval"."status" = 'open'`, params: [] },
    });

    const checks = getTableConfig(schema.container_usage_interval).checks.map(check => check.name);
    expect(checks).toEqual([
      'container_usage_interval_subject_type',
      'container_usage_interval_actor_type',
      'container_usage_interval_context_fingerprint',
      'container_usage_interval_attribution',
      'container_usage_interval_status',
      'container_usage_interval_billing_mode',
      'container_usage_interval_paid_rate',
      'container_usage_interval_open_closed_shape',
      'container_usage_interval_time_order',
      'container_usage_interval_last_heartbeat_seq_nonnegative',
      'container_usage_interval_confirmed_seconds_nonnegative',
      'container_usage_interval_settled_billable_seconds_nonnegative',
      'container_usage_interval_final_stop_seq_positive',
    ]);
  });

  it('links the snapshot to the previous migration and records the column sort order', () => {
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
      tables: Record<
        string,
        {
          indexes: Record<
            string,
            {
              name: string;
              columns: {
                expression: string;
                isExpression: boolean;
                asc: boolean;
                nulls: string;
              }[];
              isUnique: boolean;
              concurrently: boolean;
            }
          >;
        }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);

    const table = currentSnapshot.tables['public.container_usage_interval'];
    if (!table) throw new Error('missing container_usage_interval snapshot');
    expect(Object.keys(table.indexes)).toEqual([
      'IDX_container_usage_interval_sweep',
      'IDX_container_usage_interval_session',
      'IDX_container_usage_interval_subject_started',
      'IDX_container_usage_interval_open_subject',
      INDEX_NAME,
      'UQ_container_usage_interval_single_open',
    ]);
    expect(table.indexes[INDEX_NAME]).toMatchObject({
      name: INDEX_NAME,
      isUnique: false,
      concurrently: true,
      columns: [
        { expression: 'instance_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'started_at', isExpression: false, asc: false, nulls: 'first' },
      ],
    });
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

  it('breaks out a retry-safe concurrent index build with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "container_usage_interval" USING btree ("instance_id","started_at" DESC);`,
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
    expect(sql).not.toMatch(/CREATE INDEX CONCURRENTLY IF NOT EXISTS/);
  });
});
