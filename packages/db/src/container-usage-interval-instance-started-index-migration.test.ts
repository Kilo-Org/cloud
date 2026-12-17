/**
 * Guards the concurrent unconditional index for sleeping workspace rate lookups:
 * `IDX_container_usage_interval_instance_started` on
 * `container_usage_interval (instance_id, started_at DESC NULLS FIRST)`.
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

const MIGRATION_TAG = '0496_container_usage_interval_instance_started_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_container_usage_interval_instance_started';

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

type ContainerUsageIntervalRow = {
  id: string;
  service: string;
  instance_id: string;
  started_at: string;
};

/**
 * Counts the work a planner does for the sleeping workspace lookup
 * `WHERE instance_id = $1 ORDER BY started_at DESC LIMIT 1`.
 * Only an unconditional index whose leading column is `instance_id` and whose
 * next column is `started_at DESC NULLS FIRST` can serve the query without a
 * sequential scan or sort; otherwise PostgreSQL scans the whole table.
 */
function planLatestIntervalForInstance(
  index: { columns: IndexColumn[]; where: string | null },
  rows: ContainerUsageIntervalRow[],
  instanceId: string
) {
  if (index.columns[0]?.name !== 'instance_id' || index.where !== null) {
    return {
      indexLookups: 0,
      heapFetches: rows.length,
      sortedRows: rows.length,
      total: rows.length,
    };
  }
  const matching = rows.filter(row => row.instance_id === instanceId);
  const orderedForLimitOne =
    index.columns[1]?.name === 'started_at' &&
    index.columns[1].order === 'desc' &&
    index.columns[1].nulls === 'first';
  if (!orderedForLimitOne) {
    return {
      indexLookups: matching.length,
      heapFetches: matching.length,
      sortedRows: matching.length,
      total: matching.length,
    };
  }
  return { indexLookups: 1, heapFetches: 1, sortedRows: 0, total: 1 };
}

describe('container usage interval instance started index', () => {
  it('declares the concurrent index on instance_id and started_at desc nulls first', () => {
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

  it('keeps existing container_usage_interval indexes and columns unchanged', () => {
    const indexes = indexDefinitions(schema.container_usage_interval);
    expect([...indexes.keys()]).toEqual([
      'IDX_container_usage_interval_sweep',
      'IDX_container_usage_interval_session',
      'IDX_container_usage_interval_subject_started',
      'IDX_container_usage_interval_open_subject',
      'IDX_container_usage_interval_open_actor_last_seen',
      INDEX_NAME,
      'UQ_container_usage_interval_single_open',
    ]);

    const tableConfig = getTableConfig(schema.container_usage_interval);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'id',
      'service',
      'instance_id',
      'start_epoch_ms',
      'cloud_billing_sku_id',
      'context_fingerprint',
      'subject_type',
      'subject_id',
      'actor_type',
      'actor_id',
      'session_id',
      'started_at',
      'last_seen_at',
      'last_heartbeat_seq',
      'confirmed_seconds',
      'billing_mode',
      'rate_cents_per_unit',
      'settled_billable_seconds',
      'stopped_at',
      'close_reason',
      'exit_code',
      'final_stop_seq',
      'status',
      'metadata',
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
    expect(entry.idx).toBe(496);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0495_web_session_revoked_sessions_kilo_user_id_index');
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
    expect(
      currentSnapshot.tables['public.container_usage_interval']?.indexes[INDEX_NAME]
    ).toEqual({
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

  it('serves latest interval lookups per instance via the index', () => {
    const rows: ContainerUsageIntervalRow[] = [];
    for (let instance = 0; instance < 10; instance++) {
      for (let interval = 0; interval < 500; interval++) {
        rows.push({
          id: `interval-${instance}-${interval}`,
          service: 'sandbox',
          instance_id: `instance-${instance}`,
          started_at: new Date(Date.UTC(2026, 0, 1, 0, interval)).toISOString(),
        });
      }
    }

    const indexes = indexDefinitions(schema.container_usage_interval);
    const target = indexes.get(INDEX_NAME);
    const sweep = indexes.get('IDX_container_usage_interval_sweep');
    if (!target || !sweep) {
      throw new Error('missing container_usage_interval index');
    }

    expect(rows).toHaveLength(5000);
    expect(planLatestIntervalForInstance(target, rows, 'instance-3')).toEqual({
      indexLookups: 1,
      heapFetches: 1,
      sortedRows: 0,
      total: 1,
    });
    expect(planLatestIntervalForInstance(sweep, rows, 'instance-3')).toEqual({
      indexLookups: 0,
      heapFetches: 5000,
      sortedRows: 5000,
      total: 5000,
    });

    const usableIndexes = [...indexes.entries()].filter(
      ([, index]) => index.columns[0]?.name === 'instance_id' && index.where === null
    );
    const best = Math.min(
      ...[...indexes.values()].map(
        index => planLatestIntervalForInstance(index, rows, 'instance-3').total
      )
    );
    expect(usableIndexes.map(([name]) => name)).toEqual([INDEX_NAME]);
    expect(best).toBeLessThan(rows.length / 5);
  });
});
