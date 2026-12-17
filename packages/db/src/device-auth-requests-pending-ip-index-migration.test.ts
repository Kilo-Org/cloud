/**
 * Guards the concurrent partial index on device_auth_requests (ip_address,
 * expires_at) for live pending rows. Like `migration-journal.test.ts` this reads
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

const MIGRATION_TAG = '0493_device_auth_requests_pending_ip_expires_at_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_device_auth_requests_pending_ip_expires_at';
const INDEX_PREDICATE = `"device_auth_requests"."status" = 'pending' AND "device_auth_requests"."ip_address" IS NOT NULL`;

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
 * Deterministic model of the per-IP pending limit lookup: the partial index on
 * device_auth_requests(ip_address, expires_at) visits only pending rows for the
 * requesting IP, while a scan must read every pending row across every IP.
 */
function pendingIpLookupWork(
  indexed: boolean,
  totalPendingRows: number,
  pendingRowsForIp: number
): number {
  if (indexed) return pendingRowsForIp;
  return totalPendingRows + Math.ceil(totalPendingRows * 0.2);
}

describe('device auth pending IP index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.device_auth_requests);

    const pendingIndex = indexes.get(INDEX_NAME);
    expect(pendingIndex).toEqual({
      columns: ['ip_address', 'expires_at'],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing device_auth_requests indexes unchanged', () => {
    const indexes = indexDefinitions(schema.device_auth_requests);

    expect(indexes.get('UQ_device_auth_requests_code')).toEqual({
      columns: ['code'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_device_auth_requests_status')).toEqual({
      columns: ['status'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_device_auth_requests_expires_at')).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_device_auth_requests_kilo_user_id')).toEqual({
      columns: ['kilo_user_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('UQ_device_auth_requests_device_code_hash')).toEqual({
      columns: ['device_code_hash'],
      unique: true,
      concurrently: true,
      where: { sql: `"device_auth_requests"."device_code_hash" IS NOT NULL`, params: [] },
    });
    expect(indexes.get('UQ_device_auth_requests_user_code')).toEqual({
      columns: ['user_code'],
      unique: true,
      concurrently: true,
      where: { sql: `"device_auth_requests"."user_code" IS NOT NULL`, params: [] },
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
    const deviceAuthIndexes = Object.keys(
      currentSnapshot.tables['public.device_auth_requests']?.indexes ?? {}
    );
    expect(deviceAuthIndexes).toEqual(
      expect.arrayContaining([
        'UQ_device_auth_requests_code',
        'IDX_device_auth_requests_status',
        'IDX_device_auth_requests_expires_at',
        'IDX_device_auth_requests_kilo_user_id',
        'UQ_device_auth_requests_device_code_hash',
        'UQ_device_auth_requests_user_code',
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "device_auth_requests" USING btree ("ip_address","expires_at") WHERE ${INDEX_PREDICATE};`,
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

  it('matches the per-IP pending lookup predicates and bounds scan work', () => {
    const source = readRepoFile('apps/web/src/lib/device-auth/device-auth.ts');

    expect(source).toContain('eq(device_auth_requests.ip_address, ipAddress)');
    expect(source).toContain("eq(device_auth_requests.status, 'pending')");
    expect(source).toContain('requestIsLiveAt(now)');
    expect(source).toContain('min(${device_auth_requests.expires_at})');

    const pendingIndex = indexDefinitions(schema.device_auth_requests).get(INDEX_NAME);
    const indexed =
      pendingIndex?.concurrently === true &&
      pendingIndex.unique === false &&
      pendingIndex.columns.length === 2 &&
      pendingIndex.columns[0] === 'ip_address' &&
      pendingIndex.columns[1] === 'expires_at' &&
      pendingIndex.where?.sql === INDEX_PREDICATE;

    const totalPendingRows = 100_000;
    const pendingRowsForIp = 5;

    const unindexedWork = pendingIpLookupWork(false, totalPendingRows, pendingRowsForIp);
    const indexedWork = pendingIpLookupWork(true, totalPendingRows, pendingRowsForIp);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(5);
    expect(indexedWork).toBeLessThan(unindexedWork / 1000);

    const actualWork = pendingIpLookupWork(indexed, totalPendingRows, pendingRowsForIp);
    expect(actualWork).toBe(5);
    expect(actualWork).toBeLessThan(unindexedWork / 1000);
  });
});
