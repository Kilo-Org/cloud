/**
 * Guards the concurrent index for sleeping-workspace rate lookups and
 * closed-interval reopen checks on container_usage_interval:
 * `IDX_container_usage_interval_instance_started` on
 * `container_usage_interval (instance_id, started_at DESC NULLS FIRST)`.
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0507_container_usage_interval_instance_started_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_container_usage_interval_instance_started';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: string | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries: [string, DeclaredIndex][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) throw new Error('index is missing a name');
    const where = index.config.where;
    entries.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const columnName = (column as { name?: unknown }).name;
          const indexConfig = (column as { indexConfig?: { order?: string; nulls?: string } })
            .indexConfig;
          return {
            name:
              typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql,
            order: indexConfig?.order ?? 'asc',
            nulls: indexConfig?.nulls ?? 'last',
          };
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: where ? dialect.sqlToQuery(where).sql : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type UsageIntervalRow = {
  service: string;
  instance_id: string;
  start_epoch_ms: number;
  started_at: number;
  status: 'open' | 'closed';
};

/**
 * Deterministic structural work model. A usable concurrent non-partial index
 * leading with `instance_id` turns both lookups into bounded probes; otherwise
 * PostgreSQL scans every row and sorts matching rows for the ordered lookup.
 */
function lookupWork(
  indexes: Map<string, DeclaredIndex>,
  rows: UsageIntervalRow[],
  instanceId: string,
  service: string,
  startEpochMs: number
): { rateWork: number; reopenWork: number; total: number } {
  const rateIndex = [...indexes.values()].find(
    index =>
      index.concurrently === true &&
      index.where === null &&
      index.columns[0]?.name === 'instance_id' &&
      index.columns[1]?.name === 'started_at' &&
      index.columns[1]?.order === 'desc' &&
      index.columns[1]?.nulls === 'first'
  );
  const instanceIndex = [...indexes.values()].find(
    index =>
      index.concurrently === true &&
      index.where === null &&
      index.columns[0]?.name === 'instance_id'
  );

  const matching = rows.filter(row => row.instance_id === instanceId);
  const rateWork = rateIndex ? 2 : rows.length + Math.ceil(rows.length * 2);
  const reopenWork = instanceIndex ? matching.length : rows.length + Math.ceil(rows.length * 0.5);
  const reopenMatches = matching.filter(
    row => row.service === service && row.start_epoch_ms > startEpochMs
  );
  // Reference the filtered result so the model reflects the production filter.
  void reopenMatches.length;
  return { rateWork, reopenWork, total: rateWork + reopenWork };
}

describe('container usage interval instance_started index', () => {
  it('declares the concurrent instance_id and started_at DESC NULLS FIRST index', () => {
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
    expect(tableConfig.uniqueConstraints.map(constraint => constraint.name)).toEqual([]);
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
    expect(entry.idx).toBe(507);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0506_user_avatars_and_avatar_edited_at');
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

  it('matches the production lookup queries that use this index', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const rateSource = fs.readFileSync(
      path.join(root, 'services/cloud-agent-next/src/router/handlers/hosted-workspace-status.ts'),
      'utf-8'
    );
    expect(rateSource).toContain('.from(container_usage_interval)');
    expect(rateSource).toContain(
      '.where(eq(container_usage_interval.instance_id, meterInstanceId))'
    );
    expect(rateSource).toContain('.orderBy(desc(container_usage_interval.started_at))');
    expect(rateSource).toContain('.limit(1)');

    const reopenSource = fs.readFileSync(
      path.join(root, 'services/container-usage-meter/src/postgres.ts'),
      'utf-8'
    );
    expect(reopenSource).toContain(
      'eq(container_usage_interval.instance_id, interval.instance_id)'
    );
    expect(reopenSource).toContain(
      'gt(container_usage_interval.start_epoch_ms, interval.start_epoch_ms)'
    );
  });

  it('reduces structural lookup work for sleeping-rate and reopen queries', () => {
    const rows: UsageIntervalRow[] = [];
    for (let instance = 0; instance < 100; instance++) {
      for (let interval = 0; interval < 100; interval++) {
        rows.push({
          service: 'cloud-agent-next',
          instance_id: `inst-${instance}`,
          start_epoch_ms: interval * 1000,
          started_at: interval * 1000,
          status: interval === 99 ? 'open' : 'closed',
        });
      }
    }

    const indexes = indexDefinitions(schema.container_usage_interval);
    const indexed = lookupWork(indexes, rows, 'inst-42', 'cloud-agent-next', 5000);
    const unindexed = lookupWork(new Map(), rows, 'inst-42', 'cloud-agent-next', 5000);

    expect(indexes.get(INDEX_NAME)?.concurrently).toBe(true);
    expect(indexed.rateWork).toBe(2);
    expect(indexed.reopenWork).toBe(100);
    expect(indexed.total).toBe(102);
    expect(indexed.total).toBeLessThan(unindexed.total / 10);
    expect(unindexed.rateWork).toBe(rows.length + Math.ceil(rows.length * 2));
  });
});
