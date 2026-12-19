/**
 * Guards the concurrent partial composite B-tree index on
 * `microdollar_usage_metadata`: `idx_microdollar_usage_metadata_auto_model_id_created_at`
 * on `(auto_model_id, created_at) WHERE auto_model_id IS NOT NULL`. Auto-routing
 * usage aggregations join `auto_model` on `auto_model_id` and bound `created_at`
 * to a window, so the index keeps those lookups from scanning all non-auto
 * traffic in that window. Like `migration-journal.test.ts` this reads generated
 * files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0533_microdollar_usage_metadata_auto_model_created_at_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'idx_microdollar_usage_metadata_auto_model_id_created_at';

type WhereQuery = { sql: string; params: unknown[] };
type DeclaredIndex = {
  columns: string[];
  unique: boolean;
  concurrently: boolean | undefined;
  method: string | undefined;
  where: WhereQuery | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries: [string, DeclaredIndex][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) continue;
    const where = index.config.where;
    const method = (index.config as { method?: string }).method;
    entries.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const name = (column as { name?: unknown }).name;
          return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently ?? false,
        method,
        where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readSnapshot(idx: number): {
  id: string;
  prevId: string;
  tables: Record<string, { indexes: Record<string, unknown> }>;
} {
  return JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        'migrations',
        'meta',
        `${idx.toString().padStart(4, '0')}_snapshot.json`
      ),
      'utf-8'
    )
  );
}

type MetadataRow = {
  auto_model_id: number | null;
  created_at: number;
};

/**
 * Deterministic structural work model for an auto-model/time-window lookup.
 * Without the partial composite index, the planner only has `(created_at)` and
 * scans every row in the time window, including non-auto rows, before filtering
 * by `auto_model_id`. The partial composite index probes only matching auto
 * rows in the window and skips non-auto entries entirely.
 */
function autoModelWindowWork(
  indexes: Map<string, DeclaredIndex>,
  rows: MetadataRow[],
  autoModelId: number,
  from: number,
  to: number
): number {
  const inWindow = rows.filter(row => row.created_at >= from && row.created_at < to);
  const matches = inWindow.filter(row => row.auto_model_id === autoModelId).length;
  const index = indexes.get(INDEX_NAME);
  if (
    index &&
    index.concurrently === true &&
    index.columns.length === 2 &&
    index.columns[0] === 'auto_model_id' &&
    index.columns[1] === 'created_at' &&
    index.where?.sql === `"microdollar_usage_metadata"."auto_model_id" is not null`
  ) {
    return matches + 1;
  }
  return inWindow.length + matches;
}

describe('microdollar_usage_metadata auto-model/time index migration', () => {
  it('declares the concurrent partial composite btree index', () => {
    const indexes = indexDefinitions(schema.microdollar_usage_metadata);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['auto_model_id', 'created_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: `"microdollar_usage_metadata"."auto_model_id" is not null`,
        params: [],
      },
    });
  });

  it('keeps every existing column and index unchanged', () => {
    const indexes = indexDefinitions(schema.microdollar_usage_metadata);
    expect(indexes.get('idx_microdollar_usage_metadata_created_at')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('idx_microdollar_usage_metadata_session_id')).toEqual({
      columns: ['session_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: {
        sql: `"microdollar_usage_metadata"."session_id" is not null`,
        params: [],
      },
    });
    expect([...indexes.keys()]).toEqual([
      'idx_microdollar_usage_metadata_created_at',
      'idx_microdollar_usage_metadata_session_id',
      INDEX_NAME,
    ]);

    const columns = getTableConfig(schema.microdollar_usage_metadata).columns.map(
      column => column.name
    );
    expect(columns).toContain('auto_model_id');
    expect(columns).toContain('created_at');
    expect(columns).toContain('session_id');
    expect(columns).toContain('routing_outcome');
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(533);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0532_auto_routing_usage_hourly_hour_btree_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(
      currentSnapshot.tables['public.microdollar_usage_metadata']?.indexes[INDEX_NAME]
    ).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'auto_model_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: `"microdollar_usage_metadata"."auto_model_id" is not null`,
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "microdollar_usage_metadata" USING btree ("auto_model_id","created_at") WHERE "microdollar_usage_metadata"."auto_model_id" IS NOT NULL;`,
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

  it('keeps auto-model window lookups selective over non-auto traffic', () => {
    const rows: MetadataRow[] = [];
    for (let index = 0; index < 5000; index++) {
      rows.push({
        auto_model_id: null,
        created_at: 1000 + index,
      });
    }
    for (let index = 0; index < 5; index++) {
      rows.push({
        auto_model_id: 7,
        created_at: 1000 + index,
      });
    }

    const indexes = indexDefinitions(schema.microdollar_usage_metadata);
    const withComposite = autoModelWindowWork(indexes, rows, 7, 1000, 6000);
    const legacyOnly = autoModelWindowWork(new Map(), rows, 7, 1000, 6000);

    expect(withComposite).toBe(6);
    expect(legacyOnly).toBe(rows.length + 5);
    expect(withComposite).toBeLessThan(legacyOnly / 100);
  });
});
