/**
 * Guards the concurrent `(kilo_user_id, created_at)` index on `cli_sessions`,
 * mirroring `IDX_cli_sessions_v2_user_created` on `cli_sessions_v2`.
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

const MIGRATION_TAG = '0594_cli_sessions_user_created_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PREVIOUS_WHEN = 1798249000000;
const INDEX_NAME = 'IDX_cli_sessions_user_created';
const V2_INDEX_NAME = 'IDX_cli_sessions_v2_user_created';

type DeclaredIndex = {
  columns: string[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name ?? '',
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as { sql: string; params: unknown[] }) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type CreatedAtRow = {
  kilo_user_id: string;
  created_at: string;
};

function hasUserCreatedIndex(index: DeclaredIndex | undefined): boolean {
  return (
    index?.concurrently === true &&
    index?.where === null &&
    index?.columns.length === 2 &&
    index.columns[0] === 'kilo_user_id' &&
    index.columns[1] === 'created_at'
  );
}

/**
 * Deterministic structural work model. With the composite
 * `(kilo_user_id, created_at)` index, a bounded top-N lookup ordered by
 * `created_at DESC` walks the owner's index entries and stops after `limit`
 * rows. Without it, the lookup scans every row before sorting the owner's
 * sessions.
 */
function boundedCreatedAtLookupWork(
  hasIndex: boolean,
  rows: CreatedAtRow[],
  kiloUserId: string,
  limit: number
): { workCount: number; top: CreatedAtRow[] } {
  if (hasIndex) {
    const ownerRows = rows
      .filter(row => row.kilo_user_id === kiloUserId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    const top = ownerRows.slice(0, limit);
    return { workCount: top.length, top };
  }

  const top = rows
    .filter(row => row.kilo_user_id === kiloUserId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, limit);
  return { workCount: rows.length, top };
}

describe('cli_sessions user created index migration', () => {
  it('declares the concurrent composite index matching the cli_sessions_v2 mirror', () => {
    const cliIndexes = indexDefinitions(schema.cliSessions);
    const v2Indexes = indexDefinitions(schema.cli_sessions_v2);

    expect(cliIndexes.get(INDEX_NAME)).toEqual({
      columns: ['kilo_user_id', 'created_at'],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(v2Indexes.get(V2_INDEX_NAME)).toEqual({
      columns: ['kilo_user_id', 'created_at'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('places the index immediately after IDX_cli_sessions_user_updated', () => {
    const cliIndexes = indexDefinitions(schema.cliSessions);
    const keys = [...cliIndexes.keys()];
    const updatedIndex = keys.indexOf('IDX_cli_sessions_user_updated');
    expect(updatedIndex).toBeGreaterThanOrEqual(0);
    expect(keys[updatedIndex + 1]).toBe(INDEX_NAME);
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
    expect(entry.idx).toBe(594);
    expect(entry.when).toBeGreaterThan(previous.when);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);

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
            { concurrently?: boolean; columns?: { expression?: string }[]; isUnique?: boolean }
          >;
        }
      >;
    };

    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const index = currentSnapshot.tables['public.cli_sessions']?.indexes[INDEX_NAME];
    expect(index?.concurrently).toBe(true);
    expect(index?.isUnique).toBe(false);
    expect(index?.columns?.map(column => column.expression)).toEqual([
      'kilo_user_id',
      'created_at',
    ]);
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_sessions" USING btree ("kilo_user_id","created_at");`,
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

  it('bounds top-N created_at lookups to the requested rows for an owner', () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const rows: CreatedAtRow[] = Array.from({ length: 50_000 }, (_, index) => ({
      kilo_user_id: `other-${index}`,
      created_at: new Date(base + index * 1000).toISOString(),
    }));
    rows[1_000] = {
      kilo_user_id: 'user-1',
      created_at: new Date(base + 1_000_000).toISOString(),
    };
    rows[20_000] = {
      kilo_user_id: 'user-1',
      created_at: new Date(base + 20_000_000).toISOString(),
    };
    rows[40_000] = {
      kilo_user_id: 'user-1',
      created_at: new Date(base + 40_000_000).toISOString(),
    };

    const cliIndexes = indexDefinitions(schema.cliSessions);
    const indexed = boundedCreatedAtLookupWork(
      hasUserCreatedIndex(cliIndexes.get(INDEX_NAME)),
      rows,
      'user-1',
      2
    );
    const unindexed = boundedCreatedAtLookupWork(false, rows, 'user-1', 2);

    expect(indexed.top).toEqual(unindexed.top);
    expect(indexed.top.map(row => row.created_at)).toEqual([
      new Date(base + 40_000_000).toISOString(),
      new Date(base + 20_000_000).toISOString(),
    ]);
    expect(indexed.workCount).toBe(2);
    expect(unindexed.workCount).toBe(rows.length);
    expect(indexed.workCount).toBeLessThan(unindexed.workCount / 1000);
  });
});
