/**
 * Guards the concurrent unconditional index for sleeping workspace rate and
 * interval reopen lookups:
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

const MIGRATION_TAG = '0493_container_usage_interval_instance_started_index';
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

type IntervalRow = {
  instance_id: string;
  started_at: string;
  status: 'open' | 'closed';
};

/**
 * Counts the work a planner does for `WHERE instance_id = $1 ORDER BY started_at
 * DESC LIMIT 1`. Only an unconditional index leading with `instance_id` and
 * ordering `started_at` descending can serve both open and closed rows without
 * scanning the whole append-only table or sorting it.
 */
function planInstanceLatestLookup(
  index: { columns: IndexColumn[]; where: string | null },
  rows: IntervalRow[],
  instanceId: string
) {
  const leading = index.columns[0];
  const ordered = index.columns[1];
  const matchesOrder =
    ordered?.name === 'started_at' && ordered.order === 'desc' && ordered.nulls === 'first';
  if (leading?.name !== 'instance_id' || index.where !== null) {
    const matching = rows.filter(row => row.instance_id === instanceId);
    const sortComparisons = Math.max(0, matching.length - 1);
    return {
      indexProbes: 0,
      heapFetches: rows.length,
      sortComparisons,
      total: rows.length + sortComparisons,
    };
  }
  const matching = rows.filter(row => row.instance_id === instanceId);
  const sortComparisons = matchesOrder ? 0 : Math.max(0, matching.length - 1);
  return {
    indexProbes: matching.length,
    heapFetches: matching.length,
    sortComparisons,
    total: matching.length + matching.length + sortComparisons,
  };
}

describe('container usage interval instance_started index', () => {
  it('declares the concurrent unconditional index on instance_id and started_at DESC NULLS FIRST', () => {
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

  it('keeps every existing index and constraint unchanged', () => {
    const indexes = indexDefinitions(schema.container_usage_interval);
    expect([...indexes.keys()]).toEqual([
      'IDX_container_usage_interval_sweep',
      INDEX_NAME,
      'IDX_container_usage_interval_session',
      'IDX_container_usage_interval_subject_started',
      'IDX_container_usage_interval_open_subject',
      'IDX_container_usage_interval_open_actor_last_seen',
      'UQ_container_usage_interval_single_open',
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
    expect(indexes.get('IDX_container_usage_interval_session')).toEqual({
      columns: [{ name: 'session_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: `"container_usage_interval"."session_id" IS NOT NULL`,
    });
    expect(indexes.get('IDX_container_usage_interval_open_subject')).toEqual({
      columns: [
        { name: 'subject_type', order: 'asc', nulls: 'last' },
        { name: 'subject_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: `"container_usage_interval"."status" = 'open'`,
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
    expect(tableConfig.checks.map(check => check.name).sort()).toEqual([
      'container_usage_interval_actor_type',
      'container_usage_interval_attribution',
      'container_usage_interval_billing_mode',
      'container_usage_interval_confirmed_seconds_nonnegative',
      'container_usage_interval_context_fingerprint',
      'container_usage_interval_final_stop_seq_positive',
      'container_usage_interval_last_heartbeat_seq_nonnegative',
      'container_usage_interval_open_closed_shape',
      'container_usage_interval_paid_rate',
      'container_usage_interval_settled_billable_seconds_nonnegative',
      'container_usage_interval_status',
      'container_usage_interval_subject_type',
      'container_usage_interval_time_order',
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
    expect(entry.idx).toBe(493);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0492_organizations_active_oss_sponsorship_name_index');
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

  it('serves open and closed instance lookups via the unconditional index, not a sequential scan', () => {
    const rows: IntervalRow[] = [];
    for (let instance = 0; instance < 100; instance++) {
      for (let interval = 0; interval < 20; interval++) {
        rows.push({
          instance_id: `instance-${instance}`,
          started_at: new Date(Date.UTC(2026, 0, 1, 0, interval)).toISOString(),
          status: interval === 19 ? 'open' : 'closed',
        });
      }
    }

    const indexes = indexDefinitions(schema.container_usage_interval);
    const unconditional = indexes.get(INDEX_NAME);
    const openSubject = indexes.get('IDX_container_usage_interval_open_subject');
    if (!unconditional || !openSubject) throw new Error('missing container usage interval index');

    expect(rows).toHaveLength(2000);
    expect(planInstanceLatestLookup(unconditional, rows, 'instance-3')).toEqual({
      indexProbes: 20,
      heapFetches: 20,
      sortComparisons: 0,
      total: 40,
    });
    expect(planInstanceLatestLookup(openSubject, rows, 'instance-3')).toEqual({
      indexProbes: 0,
      heapFetches: 2000,
      sortComparisons: 19,
      total: 2019,
    });

    const usableIndexes = [...indexes.entries()].filter(
      ([, index]) =>
        index.columns[0]?.name === 'instance_id' &&
        index.columns[1]?.name === 'started_at' &&
        index.columns[1]?.order === 'desc' &&
        index.columns[1]?.nulls === 'first' &&
        index.where === null
    );
    const best = Math.min(
      ...[...indexes.values()].map(
        index => planInstanceLatestLookup(index, rows, 'instance-3').total
      )
    );
    expect(usableIndexes.map(([name]) => name)).toEqual([INDEX_NAME]);
    expect(best).toBeLessThan(rows.length / 5);
  });
});
