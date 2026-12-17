/**
 * Guards the concurrent index on container_usage_interval (instance_id,
 * started_at DESC NULLS FIRST) for sleeping workspace rate lookups. Like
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

const MIGRATION_TAG = '0498_container_usage_interval_instance_started_index';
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
          where: where ? dialect.sqlToQuery(where) : null,
        },
      ];
    })
  );
}

function isExpectedIndex(columns: IndexColumn[]): boolean {
  const first = columns[0];
  const second = columns[1];
  return (
    columns.length === 2 &&
    first !== undefined &&
    second !== undefined &&
    first.name === 'instance_id' &&
    first.order === 'asc' &&
    first.nulls === 'last' &&
    second.name === 'started_at' &&
    second.order === 'desc' &&
    second.nulls === 'first'
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', '..', relativePath), 'utf-8');
}

/**
 * Deterministic model of the sleeping workspace rate lookup: the index on
 * (instance_id, started_at DESC NULLS FIRST) finds the newest interval for an
 * instance with a bounded index walk, while a scan visits every interval and
 * sorts the matching rows to pick the latest.
 */
function latestIntervalLookupWork(indexed: boolean, totalRows: number): number {
  if (indexed) return Math.ceil(Math.log2(totalRows)) + 1;
  return totalRows + totalRows * Math.ceil(Math.log2(totalRows));
}

describe('container usage interval instance started index', () => {
  it('declares the concurrent index in the schema', () => {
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

  it('keeps the existing container_usage_interval indexes unchanged', () => {
    const indexes = indexDefinitions(schema.container_usage_interval);

    expect([...indexes.keys()]).toEqual([
      'IDX_container_usage_interval_sweep',
      'IDX_container_usage_interval_session',
      'IDX_container_usage_interval_subject_started',
      INDEX_NAME,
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
      where: { sql: `"container_usage_interval"."session_id" IS NOT NULL`, params: [] },
    });
    expect(indexes.get('IDX_container_usage_interval_subject_started')).toEqual({
      columns: [
        { name: 'subject_type', order: 'asc', nulls: 'last' },
        { name: 'subject_id', order: 'asc', nulls: 'last' },
        { name: 'started_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_container_usage_interval_open_subject')).toEqual({
      columns: [
        { name: 'subject_type', order: 'asc', nulls: 'last' },
        { name: 'subject_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: `"container_usage_interval"."status" = 'open'`, params: [] },
    });
    expect(indexes.get('IDX_container_usage_interval_open_actor_last_seen')).toEqual({
      columns: [
        { name: 'actor_type', order: 'asc', nulls: 'last' },
        { name: 'actor_id', order: 'asc', nulls: 'last' },
        { name: 'last_seen_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: `"container_usage_interval"."status" = 'open'`, params: [] },
    });
    expect(indexes.get('UQ_container_usage_interval_single_open')).toEqual({
      columns: [
        { name: 'service', order: 'asc', nulls: 'last' },
        { name: 'instance_id', order: 'asc', nulls: 'last' },
      ],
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
    expect(entry.idx).toBe(498);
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
        'UQ_container_usage_interval_single_open',
        INDEX_NAME,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
  });

  it('matches the sleeping workspace rate lookup and bounds scan work', () => {
    const source = readRepoFile(
      'services/cloud-agent-next/src/router/handlers/hosted-workspace-status.ts'
    );

    expect(source).toContain('eq(container_usage_interval.instance_id, meterInstanceId)');
    expect(source).toContain('desc(container_usage_interval.started_at)');
    expect(source).toContain('.from(container_usage_interval)');
    expect(source).toContain('.limit(1)');

    const currentIndex = indexDefinitions(schema.container_usage_interval).get(INDEX_NAME);
    const indexed =
      currentIndex?.concurrently === true &&
      currentIndex.unique === false &&
      isExpectedIndex(currentIndex.columns) &&
      currentIndex.where === null;

    const totalRows = 100_000;
    const unindexedWork = latestIntervalLookupWork(false, totalRows);
    const indexedWork = latestIntervalLookupWork(true, totalRows);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(Math.ceil(Math.log2(totalRows)) + 1);

    const actualWork = latestIntervalLookupWork(indexed, totalRows);
    expect(actualWork).toBe(indexedWork);
    expect(actualWork).toBeLessThan(unindexedWork / 1000);
  });
});
