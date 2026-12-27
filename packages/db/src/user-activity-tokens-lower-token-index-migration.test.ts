/**
 * Guards the concurrent functional index for case-insensitive activity-token
 * lookups: `IDX_user_activity_tokens_lower_token` on
 * `user_activity_tokens (lower("token"))`. Like `migration-journal.test.ts`
 * this reads generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0589_user_activity_tokens_lower_token_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const TABLE_NAME = 'user_activity_tokens';
const INDEX_NAME = 'IDX_user_activity_tokens_lower_token';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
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
        where: where ? dialect.sqlToQuery(where) : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type ActivityTokenRow = { token: string };

/**
 * Deterministic structural work model for `lower(token) = $1` lookups. With
 * the functional index PostgreSQL probes the matching token bucket instead of
 * scanning every row; without it each lookup reads the whole table.
 */
function tokenLookupWork(
  indexes: Map<string, DeclaredIndex>,
  rows: ActivityTokenRow[],
  lookups: string[]
): { scanned: number; indexed: boolean } {
  const index = indexes.get(INDEX_NAME);
  const indexed =
    index?.concurrently === true &&
    index.unique === false &&
    index.where === null &&
    index.columns.length === 1 &&
    index.columns[0]?.name === 'lower("token")' &&
    index.columns[0]?.order === 'asc';
  if (!indexed) {
    return { scanned: rows.length * lookups.length, indexed: false };
  }
  const buckets = new Map<string, number>();
  for (const row of rows) {
    const key = row.token.toLowerCase();
    buckets.set(key, (buckets.get(key) ?? 0) + 1);
  }
  let scanned = rows.length;
  for (const lookup of lookups) {
    scanned += buckets.get(lookup.toLowerCase()) ?? 0;
  }
  return { scanned, indexed: true };
}

describe('user_activity_tokens lower(token) index', () => {
  it('declares the concurrent functional index on lower(token)', () => {
    const indexes = indexDefinitions(schema.user_activity_tokens);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'lower("token")', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps existing user_activity_tokens indexes unchanged', () => {
    const indexes = indexDefinitions(schema.user_activity_tokens);
    expect([...indexes.keys()]).toEqual([
      'UQ_user_activity_tokens_live_ios_activity',
      'IDX_user_activity_tokens_user_org',
      'IDX_user_activity_tokens_live_session',
      'IDX_user_activity_tokens_uts_sid',
      INDEX_NAME,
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
    expect(entry.idx).toBe(589);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0588_user_deletion_queue_indexes');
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
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [{ expression: 'lower("token")', isExpression: true, asc: true, nulls: 'last' }],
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree (lower("token"));`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('serves lower(token) lookups without scanning the whole table when indexed', () => {
    const rows: ActivityTokenRow[] = Array.from({ length: 20_000 }, (_, index) => ({
      token: `ABCDEF${String(index).padStart(10, '0')}`,
    }));
    const lookups = Array.from(
      { length: 200 },
      (_, index) => `abcdef${String(index * 10).padStart(10, '0')}`
    );
    const indexes = indexDefinitions(schema.user_activity_tokens);
    const indexed = tokenLookupWork(indexes, rows, lookups);
    const unindexed = tokenLookupWork(new Map(), rows, lookups);

    expect(indexed).toEqual({ scanned: 20_000 + lookups.length, indexed: true });
    expect(unindexed).toEqual({ scanned: rows.length * lookups.length, indexed: false });
    expect(indexed.scanned).toBeLessThan(unindexed.scanned / 100);
  });
});
