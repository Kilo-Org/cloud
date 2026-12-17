/**
 * Guards the concurrent unconditional index for unfiltered
 * `web_session_revoked_sessions.kilo_user_id` deletes:
 * `IDX_web_session_revoked_sessions_kilo_user_id` on
 * `web_session_revoked_sessions (kilo_user_id)`.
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

const MIGRATION_TAG = '0495_web_session_revoked_sessions_kilo_user_id_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_web_session_revoked_sessions_kilo_user_id';

type IndexColumn = { name: string };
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

type RevokedSessionRow = {
  session_id_hash: string;
  kilo_user_id: string;
};

/**
 * Counts the work a planner does for an unfiltered `WHERE kilo_user_id = $1`.
 * Only an index whose leading column is `kilo_user_id` and which has no partial
 * predicate can serve the query; otherwise PostgreSQL scans the whole table.
 */
function planUnfilteredUserIdLookup(
  index: { columns: IndexColumn[]; where: string | null },
  rows: RevokedSessionRow[],
  userId: string
) {
  if (index.columns[0]?.name !== 'kilo_user_id' || index.where !== null) {
    return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
  }
  const matching = rows.filter(row => row.kilo_user_id === userId);
  return { indexProbes: matching.length, heapFetches: matching.length, total: matching.length };
}

describe('web session revoked sessions kilo_user_id index', () => {
  it('declares the concurrent unconditional index on kilo_user_id', () => {
    const indexes = indexDefinitions(schema.web_session_revoked_sessions);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'kilo_user_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the expires_at index and primary key unchanged', () => {
    const indexes = indexDefinitions(schema.web_session_revoked_sessions);
    expect([...indexes.keys()]).toEqual([
      'IDX_web_session_revoked_sessions_expires_at',
      INDEX_NAME,
    ]);
    expect(indexes.get('IDX_web_session_revoked_sessions_expires_at')).toEqual({
      columns: [{ name: 'expires_at', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });

    const tableConfig = getTableConfig(schema.web_session_revoked_sessions);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'session_id_hash',
      'kilo_user_id',
      'expires_at',
      'created_at',
    ]);
    expect(tableConfig.columns.find(column => column.primary)?.name).toBe('session_id_hash');
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(495);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0494_device_session_realtime_closes_lookup_indexes');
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
      currentSnapshot.tables['public.web_session_revoked_sessions']?.indexes[INDEX_NAME]
    ).toEqual({
      name: INDEX_NAME,
      columns: [{ expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' }],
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "web_session_revoked_sessions" USING btree ("kilo_user_id");`,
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

  it('serves unfiltered kilo_user_id lookups via the unconditional index, not a sequential scan', () => {
    const rows: RevokedSessionRow[] = [];
    for (let user = 0; user < 10; user++) {
      for (let session = 0; session < 500; session++) {
        rows.push({
          session_id_hash: `hash-${user}-${session}`,
          kilo_user_id: `user-${user}`,
        });
      }
    }

    const indexes = indexDefinitions(schema.web_session_revoked_sessions);
    const unconditional = indexes.get(INDEX_NAME);
    const expiresOnly = indexes.get('IDX_web_session_revoked_sessions_expires_at');
    if (!unconditional || !expiresOnly) {
      throw new Error('missing web session revoked sessions index');
    }

    expect(rows).toHaveLength(5000);
    expect(planUnfilteredUserIdLookup(unconditional, rows, 'user-3')).toEqual({
      indexProbes: 500,
      heapFetches: 500,
      total: 500,
    });
    expect(planUnfilteredUserIdLookup(expiresOnly, rows, 'user-3')).toEqual({
      indexProbes: 0,
      heapFetches: 5000,
      total: 5000,
    });

    const usableIndexes = [...indexes.entries()].filter(
      ([, index]) => index.columns[0]?.name === 'kilo_user_id' && index.where === null
    );
    const best = Math.min(
      ...[...indexes.values()].map(index => planUnfilteredUserIdLookup(index, rows, 'user-3').total)
    );
    expect(usableIndexes.map(([name]) => name)).toEqual([INDEX_NAME]);
    expect(best).toBeLessThan(rows.length / 5);
  });
});
