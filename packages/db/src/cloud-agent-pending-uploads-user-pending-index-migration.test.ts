/**
 * Guards the concurrent partial pending-upload index on
 * cloud_agent_pending_uploads. Like `migration-journal.test.ts` this reads the
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0498_cloud_agent_pending_uploads_user_pending_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cloud_agent_pending_uploads_user_pending';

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
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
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
 * Deterministic model of the per-account pending count run under the per-user
 * advisory lock. A matching partial index visits only live pending rows for the
 * user. Without it, the planner can only use the leading `kilo_user_id` column
 * of the composite index and must inspect every history row (linked, released,
 * reaped) that the table retains for the user.
 */
function countPendingWork(indexed: boolean, historicalRows: number, pendingRows: number): number {
  if (indexed) return pendingRows + Math.ceil(pendingRows * 0.2);
  return historicalRows + pendingRows + Math.ceil((historicalRows + pendingRows) * 0.2);
}

describe('cloud_agent_pending_uploads user pending index', () => {
  it('declares the partial user-pending index as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.cloud_agent_pending_uploads);

    const userPending = indexes.get(INDEX_NAME);
    expect(userPending?.columns).toEqual(['kilo_user_id']);
    expect(userPending?.unique).toBe(false);
    expect(userPending?.concurrently).toBe(true);
    expect(userPending?.where).toEqual({
      sql: `"cloud_agent_pending_uploads"."status" = 'pending'`,
      params: [],
    });
  });

  it('keeps the existing indexes unchanged', () => {
    const indexes = indexDefinitions(schema.cloud_agent_pending_uploads);

    expect(indexes.get('IDX_cloud_agent_pending_uploads_user_message_status')).toEqual({
      columns: ['kilo_user_id', 'message_uuid', 'status'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_cloud_agent_pending_uploads_expired')).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"cloud_agent_pending_uploads"."status" IN ('pending', 'released')`,
        params: [],
      },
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
      tables: Record<
        string,
        { indexes: Record<string, { concurrently?: boolean; where?: string }> }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const pendingUploadsTable = currentSnapshot.tables['public.cloud_agent_pending_uploads'];
    expect(Object.keys(pendingUploadsTable?.indexes ?? {})).toEqual(
      expect.arrayContaining([
        'IDX_cloud_agent_pending_uploads_user_message_status',
        'IDX_cloud_agent_pending_uploads_expired',
        INDEX_NAME,
      ])
    );
    expect(pendingUploadsTable?.indexes[INDEX_NAME]).toMatchObject({
      concurrently: true,
      where: `"cloud_agent_pending_uploads"."status" = 'pending'`,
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

  it('breaks out a retry-safe concurrent index build with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cloud_agent_pending_uploads" USING btree ("kilo_user_id") WHERE "cloud_agent_pending_uploads"."status" = 'pending';`,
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

  it('bounds the account-wide pending count work with the partial index', () => {
    const indexes = indexDefinitions(schema.cloud_agent_pending_uploads);
    const userPending = indexes.get(INDEX_NAME);
    const userPendingIndexed =
      userPending?.concurrently === true &&
      userPending.columns.length === 1 &&
      userPending.columns[0] === 'kilo_user_id' &&
      userPending.where?.sql === `"cloud_agent_pending_uploads"."status" = 'pending'`;

    const historicalRows = 50_000;
    const pendingRows = 50;

    const indexedWork = countPendingWork(true, historicalRows, pendingRows);
    const unindexedWork = countPendingWork(false, historicalRows, pendingRows);
    expect(userPendingIndexed).toBe(true);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);

    const actualWork = countPendingWork(userPendingIndexed, historicalRows, pendingRows);
    expect(actualWork).toBe(indexedWork);
    expect(actualWork).toBeLessThan(unindexedWork / 100);
  });
});
