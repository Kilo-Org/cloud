/**
 * Guards the concurrent (instance_id, started_at DESC) index on
 * container_usage_interval used by sleeping workspace rate lookups. Like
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

const MIGRATION_TAG = '0493_container_usage_interval_instance_started_index';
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
            const indexed = column as { name?: unknown; indexConfig?: { order?: string } };
            if (typeof indexed.name === 'string') {
              return indexed.indexConfig?.order === 'desc' ? `${indexed.name} DESC` : indexed.name;
            }
            return dialect.sqlToQuery(column as SQL).sql;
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

/**
 * Deterministic model of a sleeping workspace rate lookup: an index on
 * (instance_id, started_at DESC) walks O(log N) entries and returns the newest
 * interval for that instance, while a heap scan must read every interval and
 * sort them.
 */
function sleepingWorkspaceRateWork(indexed: boolean, totalIntervalRows: number): number {
  if (indexed) return Math.ceil(Math.log2(totalIntervalRows + 1)) + 1;
  return totalIntervalRows + Math.ceil(totalIntervalRows * Math.log2(totalIntervalRows + 1));
}

describe('container_usage_interval instance started index', () => {
  it('declares the concurrent index in the schema', () => {
    const indexes = indexDefinitions(schema.container_usage_interval);
    const index = indexes.get(INDEX_NAME);

    expect(index?.columns).toHaveLength(2);
    expect(index?.columns[0]).toBe('instance_id');
    expect(index?.columns[1]).toMatch(/started_at/);
    expect(index?.columns[1]).toMatch(/DESC/);
    expect(index?.unique).toBe(false);
    expect(index?.concurrently).toBe(true);
    expect(index?.where).toBeNull();
  });

  it('keeps the existing indexes unchanged', () => {
    const indexes = indexDefinitions(schema.container_usage_interval);

    expect(indexes.get('IDX_container_usage_interval_sweep')).toEqual({
      columns: ['status', 'last_seen_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_container_usage_interval_subject_started')).toEqual({
      columns: ['subject_type', 'subject_id', 'started_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('UQ_container_usage_interval_single_open')).toEqual({
      columns: ['service', 'instance_id'],
      unique: true,
      concurrently: undefined,
      where: { sql: `"container_usage_interval"."status" = 'open'`, params: [] },
    });
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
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
    const intervalIndexes = Object.keys(
      currentSnapshot.tables['public.container_usage_interval']?.indexes ?? {}
    );
    expect(intervalIndexes).toEqual(
      expect.arrayContaining([
        'IDX_container_usage_interval_sweep',
        'IDX_container_usage_interval_session',
        'IDX_container_usage_interval_subject_started',
        'IDX_container_usage_interval_open_subject',
        'IDX_container_usage_interval_open_actor_last_seen',
        INDEX_NAME,
        'UQ_container_usage_interval_single_open',
      ])
    );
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "container_usage_interval" USING btree ("instance_id","started_at" DESC NULLS LAST);`,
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

  it('matches the sleeping workspace rate query and bounds lookup work', () => {
    const source = fs.readFileSync(
      path.join(
        __dirname,
        '..',
        '..',
        '..',
        'services',
        'cloud-agent-next',
        'src',
        'router',
        'handlers',
        'hosted-workspace-status.ts'
      ),
      'utf-8'
    );
    expect(source).toContain('eq(container_usage_interval.instance_id, meterInstanceId)');
    expect(source).toContain('desc(container_usage_interval.started_at)');
    expect(source).toContain('.limit(1)');

    const indexes = indexDefinitions(schema.container_usage_interval);
    const index = indexes.get(INDEX_NAME);
    const indexed =
      index?.concurrently === true &&
      index.columns.length === 2 &&
      index.columns[0] === 'instance_id' &&
      /started_at/.test(index.columns[1] ?? '') &&
      /DESC/.test(index.columns[1] ?? '') &&
      index.where === null;
    expect(indexed).toBe(true);

    const totalIntervalRows = 1_000_000;
    const indexedWork = sleepingWorkspaceRateWork(true, totalIntervalRows);
    const unindexedWork = sleepingWorkspaceRateWork(false, totalIntervalRows);
    expect(indexedWork).toBeLessThan(32);
    expect(indexedWork).toBeLessThan(unindexedWork / 1000);

    const actualWork = sleepingWorkspaceRateWork(indexed, totalIntervalRows);
    expect(actualWork).toBe(indexedWork);
  });
});
