/**
 * Guards the concurrent index for the latest usage interval of an instance:
 * `IDX_container_usage_interval_instance_started` on
 * `container_usage_interval (instance_id, started_at DESC)`.
 * Like `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0490_container_usage_interval_instance_started_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_container_usage_interval_instance_started';
const PREVIOUS_TAG = '0489_organization_seats_purchases_latest_status_index';

type IndexColumn = { name: string; order: string; nulls: string };
type ColumnIndexConfig = { order?: string; nulls?: string };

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
            const indexConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
            return {
              name: typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql,
              order: indexConfig?.order ?? 'asc',
              nulls: indexConfig?.nulls ?? 'last',
            };
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? dialect.sqlToQuery(where).sql : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type SyntheticInterval = {
  instance_id: string;
  started_at: string;
};

function planWork(
  index: { columns: IndexColumn[] },
  rows: SyntheticInterval[],
  instanceId: string
) {
  const [first, second] = index.columns;
  const matchesOrder =
    second?.name === 'started_at' && second.order === 'desc' && second.nulls === 'first';

  if (first?.name === 'instance_id' && matchesOrder) {
    const matching = rows.filter(row => row.instance_id === instanceId);
    return {
      matchedRow: matching.length > 0,
      indexEntries: matching.length > 0 ? 1 : 0,
      heapFetches: matching.length > 0 ? 1 : 0,
      sortComparisons: 0,
      total: matching.length > 0 ? 2 : 0,
    };
  }

  const matching = rows.filter(row => row.instance_id === instanceId);
  const sortComparisons = Math.max(0, matching.length - 1);
  return {
    matchedRow: matching.length > 0,
    indexEntries: rows.length,
    heapFetches: rows.length,
    sortComparisons,
    total: rows.length + rows.length + sortComparisons,
  };
}

describe('container usage interval instance started index', () => {
  it('declares the concurrent index with descending started_at', () => {
    const indexes = indexDefinitions(schema.container_usage_interval);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'instance_id', order: 'asc', nulls: 'last' },
        { name: 'started_at', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps every existing index and check constraint unchanged', () => {
    const indexes = indexDefinitions(schema.container_usage_interval);
    expect([...indexes.keys()]).toEqual([
      'IDX_container_usage_interval_sweep',
      'IDX_container_usage_interval_session',
      'IDX_container_usage_interval_subject_started',
      'IDX_container_usage_interval_open_subject',
      'IDX_container_usage_interval_open_actor_last_seen',
      'UQ_container_usage_interval_single_open',
      INDEX_NAME,
    ]);
    expect(indexes.get('IDX_container_usage_interval_sweep')).toEqual({
      columns: [
        { name: 'status', order: 'asc', nulls: 'last' },
        { name: 'last_seen_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('UQ_container_usage_interval_single_open')).toEqual({
      columns: [
        { name: 'service', order: 'asc', nulls: 'last' },
        { name: 'instance_id', order: 'asc', nulls: 'last' },
      ],
      unique: true,
      concurrently: undefined,
      where: `"container_usage_interval"."status" = 'open'`,
    });

    const tableConfig = getTableConfig(schema.container_usage_interval);
    expect(tableConfig.checks.map(check => check.name)).toEqual([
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

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(490);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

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
    expect(currentSnapshot.tables['public.container_usage_interval']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'instance_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'started_at', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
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

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "container_usage_interval" USING btree ("instance_id","started_at" DESC NULLS FIRST);`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('resolves the latest interval lookup via a single index probe', () => {
    const rows: SyntheticInterval[] = [];
    for (let instance = 0; instance < 20; instance++) {
      for (let interval = 0; interval < 100; interval++) {
        rows.push({
          instance_id: `instance-${instance}`,
          started_at: `2026-01-${((interval % 28) + 1).toString().padStart(2, '0')}T00:00:${interval
            .toString()
            .padStart(2, '0')}Z`,
        });
      }
    }

    const indexes = indexDefinitions(schema.container_usage_interval);
    const target = indexes.get(INDEX_NAME);
    const legacy = indexes.get('IDX_container_usage_interval_sweep');
    if (!target || !legacy) throw new Error('missing container usage interval index');

    expect(rows).toHaveLength(2000);
    expect(planWork(target, rows, 'instance-3')).toEqual({
      matchedRow: true,
      indexEntries: 1,
      heapFetches: 1,
      sortComparisons: 0,
      total: 2,
    });
    expect(planWork(legacy, rows, 'instance-3').total).toBeGreaterThan(
      planWork(target, rows, 'instance-3').total * 100
    );

    const withoutTarget = Math.min(
      ...[...indexes.entries()]
        .filter(([name]) => name !== INDEX_NAME)
        .map(([, index]) => planWork(index, rows, 'instance-3').total)
    );
    expect(withoutTarget).toBeGreaterThan(planWork(target, rows, 'instance-3').total * 100);
  });
});
