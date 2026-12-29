/**
 * Guards the concurrent user-scoped composite ordering indexes on
 * `cli_sessions` that include the `session_id` tiebreaker for keyset
 * pagination. Like `migration-journal.test.ts` this reads generated files and
 * schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0613_cli_sessions_user_ordering_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PREVIOUS_WHEN = 1798465464954;
const UPDATED_SESSION_INDEX = 'IDX_cli_sessions_user_updated_session';
const CREATED_SESSION_INDEX = 'IDX_cli_sessions_user_created_session';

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

type SessionRow = {
  kilo_user_id: string;
  created_at: string;
  updated_at: string;
  session_id: string;
};

type OrderColumn = 'created_at' | 'updated_at';

function hasUserOrderingSessionIndex(
  index: DeclaredIndex | undefined,
  orderColumn: OrderColumn
): boolean {
  return (
    index?.concurrently === true &&
    index?.where === null &&
    index?.unique === false &&
    index?.columns.length === 3 &&
    index.columns[0] === 'kilo_user_id' &&
    index.columns[1] === orderColumn &&
    index.columns[2] === 'session_id'
  );
}

/**
 * Deterministic structural work model for keyset pagination. With the
 * composite `(kilo_user_id, orderColumn, session_id)` index, PostgreSQL can
 * scan backward in `(orderColumn DESC, session_id DESC)` order and stop after
 * `limit` rows without sorting the owner's history. Without it, the lookup
 * reads every row and sorts.
 */
function keysetPageWork(
  hasIndex: boolean,
  rows: SessionRow[],
  kiloUserId: string,
  orderColumn: OrderColumn,
  cursor: { timestamp: string; sessionId: string } | null,
  limit: number
): { workCount: number; page: SessionRow[] } {
  const matches = rows.filter(row => {
    if (row.kilo_user_id !== kiloUserId) return false;
    if (!cursor) return true;
    const orderValue = row[orderColumn];
    return (
      orderValue < cursor.timestamp ||
      (orderValue === cursor.timestamp && row.session_id < cursor.sessionId)
    );
  });
  matches.sort((a, b) => {
    const byOrder = b[orderColumn].localeCompare(a[orderColumn]);
    return byOrder !== 0 ? byOrder : b.session_id.localeCompare(a.session_id);
  });
  const page = matches.slice(0, limit);
  return { workCount: hasIndex ? page.length : rows.length, page };
}

describe('cli_sessions user ordering session indexes migration', () => {
  it('declares both concurrent composite indexes with session_id tiebreaker', () => {
    const cliIndexes = indexDefinitions(schema.cliSessions);

    expect(cliIndexes.get(UPDATED_SESSION_INDEX)).toEqual({
      columns: ['kilo_user_id', 'updated_at', 'session_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(cliIndexes.get(CREATED_SESSION_INDEX)).toEqual({
      columns: ['kilo_user_id', 'created_at', 'session_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('preserves the existing user indexes unchanged and adjacent', () => {
    const cliIndexes = indexDefinitions(schema.cliSessions);
    const keys = [...cliIndexes.keys()];
    const updatedIndex = keys.indexOf('IDX_cli_sessions_user_updated');
    const createdIndex = keys.indexOf('IDX_cli_sessions_user_created');

    expect(updatedIndex).toBeGreaterThanOrEqual(0);
    expect(createdIndex).toBe(updatedIndex + 1);
    expect(cliIndexes.get('IDX_cli_sessions_user_updated')).toEqual({
      columns: ['kilo_user_id', 'updated_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(cliIndexes.get('IDX_cli_sessions_user_created')).toEqual({
      columns: ['kilo_user_id', 'created_at'],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(keys.slice(createdIndex + 1, createdIndex + 3)).toEqual([
      UPDATED_SESSION_INDEX,
      CREATED_SESSION_INDEX,
    ]);
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(613);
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
    const indexes = currentSnapshot.tables['public.cli_sessions']?.indexes;
    for (const [name, orderColumn] of [
      [UPDATED_SESSION_INDEX, 'updated_at'],
      [CREATED_SESSION_INDEX, 'created_at'],
    ] as const) {
      const index = indexes?.[name];
      expect(index?.concurrently).toBe(true);
      expect(index?.isUnique).toBe(false);
      expect(index?.columns?.map(column => column.expression)).toEqual([
        'kilo_user_id',
        orderColumn,
        'session_id',
      ]);
    }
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

  it('breaks out a retry-safe concurrent build for each index with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${UPDATED_SESSION_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${UPDATED_SESSION_INDEX}" ON "cli_sessions" USING btree ("kilo_user_id","updated_at","session_id");`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${CREATED_SESSION_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${CREATED_SESSION_INDEX}" ON "cli_sessions" USING btree ("kilo_user_id","created_at","session_id");`,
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

  it('bounds tie-broken keyset pages to the requested rows for an owner', () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const rows: SessionRow[] = Array.from({ length: 50_000 }, (_, index) => {
      const timestamp = new Date(base + index * 1000).toISOString();
      return {
        kilo_user_id: `other-${index}`,
        created_at: timestamp,
        updated_at: timestamp,
        session_id: `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`,
      };
    });
    rows[1_000] = {
      kilo_user_id: 'user-1',
      created_at: new Date(base + 10_000_000).toISOString(),
      updated_at: new Date(base + 30_000_000).toISOString(),
      session_id: '00000000-0000-4000-8000-000000000003',
    };
    rows[20_000] = {
      kilo_user_id: 'user-1',
      created_at: new Date(base + 20_000_000).toISOString(),
      updated_at: new Date(base + 20_000_000).toISOString(),
      session_id: '00000000-0000-4000-8000-000000000001',
    };
    rows[40_000] = {
      kilo_user_id: 'user-1',
      created_at: new Date(base + 20_000_000).toISOString(),
      updated_at: new Date(base + 40_000_000).toISOString(),
      session_id: '00000000-0000-4000-8000-000000000002',
    };

    const cliIndexes = indexDefinitions(schema.cliSessions);
    for (const [indexName, orderColumn] of [
      [UPDATED_SESSION_INDEX, 'updated_at'],
      [CREATED_SESSION_INDEX, 'created_at'],
    ] as const) {
      const hasIndex = hasUserOrderingSessionIndex(
        cliIndexes.get(indexName),
        orderColumn as OrderColumn
      );
      const cursor =
        orderColumn === 'created_at'
          ? {
              timestamp: new Date(base + 20_000_000).toISOString(),
              sessionId: '00000000-0000-4000-8000-000000000001',
            }
          : null;

      const indexed = keysetPageWork(hasIndex, rows, 'user-1', orderColumn, cursor, 2);
      const unindexed = keysetPageWork(false, rows, 'user-1', orderColumn, cursor, 2);

      expect(indexed.page).toEqual(unindexed.page);
      if (orderColumn === 'created_at') {
        expect(indexed.page.map(row => row.session_id)).toEqual([
          '00000000-0000-4000-8000-000000000003',
        ]);
      } else {
        expect(indexed.page.map(row => row.session_id)).toEqual([
          '00000000-0000-4000-8000-000000000002',
          '00000000-0000-4000-8000-000000000003',
        ]);
      }
      expect(indexed.workCount).toBe(indexed.page.length);
      expect(unindexed.workCount).toBe(rows.length);
      expect(indexed.workCount).toBeLessThan(unindexed.workCount / 1000);
    }
  });
});
