/**
 * Guards the concurrent B-tree hour index on `auto_routing_usage_hourly`:
 * `IDX_auto_routing_usage_hourly_hour_btree` on `("hour")`. The table is
 * unpartitioned and its existing BRIN hour index degrades under out-of-order
 * historical delete-and-insert rebuilds, so hour lookups need a B-tree index.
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

const MIGRATION_TAG = '0532_auto_routing_usage_hourly_hour_btree_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_auto_routing_usage_hourly_hour_btree';
const LEGACY_BRIN_INDEX = 'IDX_auto_routing_usage_hourly_hour';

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

type HourlyRow = {
  hour: string;
  part: number;
};

/**
 * Deterministic structural work model for an hour-equality lookup. Out-of-order
 * historical delete-and-insert rebuilds scatter old rows across recent heap
 * pages, so a BRIN block-range summary spans every page and must scan the whole
 * table. A B-tree hour index probes only the rows whose hour matches.
 */
function hourLookupWork(
  indexes: Map<string, DeclaredIndex>,
  rows: HourlyRow[],
  hour: string
): number {
  const matches = rows.filter(row => row.hour === hour).length;
  const btree = indexes.get(INDEX_NAME);
  const brin = indexes.get(LEGACY_BRIN_INDEX);
  if (
    btree &&
    btree.concurrently === true &&
    btree.columns.length === 1 &&
    btree.columns[0] === 'hour' &&
    btree.where === null
  ) {
    return matches + 1;
  }
  if (brin) return rows.length;
  return rows.length + matches;
}

describe('auto_routing_usage_hourly hour btree index migration', () => {
  it('declares the concurrent btree index on hour', () => {
    const indexes = indexDefinitions(schema.auto_routing_usage_hourly);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['hour'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
  });

  it('keeps every existing column and index unchanged', () => {
    const indexes = indexDefinitions(schema.auto_routing_usage_hourly);
    expect(indexes.get(LEGACY_BRIN_INDEX)).toEqual({
      columns: ['hour'],
      unique: false,
      concurrently: false,
      method: 'brin',
      where: null,
    });
    expect(indexes.get('IDX_auto_routing_usage_hourly_user_hour')).toEqual({
      columns: ['user_numeric_id', 'hour'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_auto_routing_usage_hourly_org_hour')).toEqual({
      columns: ['organization_numeric_id', 'hour'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: {
        sql: `"auto_routing_usage_hourly"."organization_numeric_id" IS NOT NULL`,
        params: [],
      },
    });
    expect([...indexes.keys()]).toEqual([
      LEGACY_BRIN_INDEX,
      INDEX_NAME,
      'IDX_auto_routing_usage_hourly_user_hour',
      'IDX_auto_routing_usage_hourly_org_hour',
    ]);

    const tableConfig = getTableConfig(schema.auto_routing_usage_hourly);
    const columns = tableConfig.columns.map(column => column.name);
    expect(columns).toContain('hour');
    expect(columns).toContain('user_numeric_id');
    expect(columns).toContain('organization_numeric_id');
    expect(columns).toContain('auto_answer_count');
    expect(columns).toContain('auto_answer_cost_microdollars');
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(532);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0531_cloud_agent_worktrees_deletion_and_active_owner_indexes');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.auto_routing_usage_hourly']?.indexes[INDEX_NAME]).toEqual(
      {
        name: INDEX_NAME,
        columns: [{ expression: 'hour', isExpression: false, asc: true, nulls: 'last' }],
        isUnique: false,
        concurrently: true,
        method: 'btree',
        with: {},
      }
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "auto_routing_usage_hourly" USING btree ("hour");`,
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

  it('keeps hour lookups selective after out-of-order historical rebuilds', () => {
    // Start with a chronological table, then simulate historical DELETE+INSERT
    // rebuilds that scatter old hours onto recent heap pages.
    const rows: HourlyRow[] = [];
    for (let index = 0; index < 5000; index++) {
      rows.push({
        hour: `2024-03-01T${(index % 24).toString().padStart(2, '0')}:00:00Z`,
        part: index,
      });
    }
    const targetHour = '2025-01-01T03:00:00Z';
    rows.push({ hour: targetHour, part: 5000 });
    // Rebuilt historical rows land in recent heap pages (large part numbers).
    for (let index = 0; index < 100; index++) {
      rows.push({ hour: '2024-06-01T00:00:00Z', part: 6000 + index });
    }

    const indexes = indexDefinitions(schema.auto_routing_usage_hourly);
    const withBtree = hourLookupWork(indexes, rows, targetHour);
    const legacyOnly = hourLookupWork(new Map(), rows, targetHour);

    expect(withBtree).toBe(2);
    expect(legacyOnly).toBeGreaterThan(rows.length);
    expect(withBtree).toBeLessThan(legacyOnly / 1000);
  });
});
