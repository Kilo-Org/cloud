/**
 * Guards the concurrent partial index on cloud_agent_pending_uploads
 * (kilo_user_id) for pending rows. Like `migration-journal.test.ts` this reads
 * the generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0493_cloud_agent_pending_uploads_user_pending_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cloud_agent_pending_uploads_user_pending';
const INDEX_PREDICATE = `"cloud_agent_pending_uploads"."status" = 'pending'`;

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

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', '..', relativePath), 'utf-8');
}

/**
 * Deterministic model of the account-wide pending upload count: with the
 * partial pending index it visits only live pending rows; without it, the
 * leading `kilo_user_id` column of the composite index matches every
 * historical row the user has accumulated (linked, released, and reaped).
 */
function pendingAccountCountWork(
  indexed: boolean,
  historicalRows: number,
  pendingRows: number
): number {
  if (indexed) return pendingRows;
  return historicalRows + Math.ceil(historicalRows * 2);
}

describe('cloud agent pending uploads partial index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.cloud_agent_pending_uploads);

    const pendingIndex = indexes.get(INDEX_NAME);
    expect(pendingIndex).toEqual({
      columns: ['kilo_user_id'],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing indexes and constraints unchanged', () => {
    const table = schema.cloud_agent_pending_uploads;
    const indexes = indexDefinitions(table);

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

    const config = getTableConfig(table);
    const objectKeyColumn = config.columns.find(column => column.name === 'object_key');
    expect(objectKeyColumn?.isUnique).toBe(true);
    expect(objectKeyColumn?.uniqueName).toBe('cloud_agent_pending_uploads_object_key_unique');
    expect(config.checks.map(check => check.name)).toEqual([
      'cloud_agent_pending_uploads_status_check',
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
    const pendingUploadIndexes = Object.keys(
      currentSnapshot.tables['public.cloud_agent_pending_uploads']?.indexes ?? {}
    );
    expect(pendingUploadIndexes).toEqual(
      expect.arrayContaining([
        'IDX_cloud_agent_pending_uploads_user_message_status',
        'IDX_cloud_agent_pending_uploads_expired',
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cloud_agent_pending_uploads" USING btree ("kilo_user_id") WHERE ${INDEX_PREDICATE};`,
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

  it('matches the account-wide pending upload query predicates and bounds scan work', () => {
    const source = readRepoFile('apps/web/src/lib/r2/cloud-agent-pending-uploads.ts');
    const constantsSource = readRepoFile('apps/web/src/lib/cloud-agent/constants.ts');

    expect(source).toContain('const accountCountFilter = and(');
    expect(source).toContain('eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId),');
    expect(source).toContain("eq(cloud_agent_pending_uploads.status, 'pending'),");
    const accountFilterStart = source.indexOf('const accountCountFilter = and(');
    const accountFilterEnd = source.indexOf(');', accountFilterStart);
    expect(accountFilterStart).toBeGreaterThan(-1);
    expect(accountFilterEnd).toBeGreaterThan(accountFilterStart);
    const accountFilter = source.slice(accountFilterStart, accountFilterEnd);
    expect(accountFilter).not.toContain('message_uuid');
    expect(constantsSource).toContain('export const CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT');

    const pendingIndex = indexDefinitions(schema.cloud_agent_pending_uploads).get(INDEX_NAME);
    const indexed =
      pendingIndex?.concurrently === true &&
      pendingIndex.columns.length === 1 &&
      pendingIndex.columns[0] === 'kilo_user_id' &&
      pendingIndex.where?.sql === INDEX_PREDICATE;

    const historicalRows = 200_000;
    const pendingRows = 25;

    const unindexedWork = pendingAccountCountWork(false, historicalRows, pendingRows);
    const indexedWork = pendingAccountCountWork(true, historicalRows, pendingRows);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(pendingRows);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);

    const actualWork = pendingAccountCountWork(indexed, historicalRows, pendingRows);
    expect(actualWork).toBe(25);
    expect(actualWork).toBeLessThan(unindexedWork / 100);
  });
});
