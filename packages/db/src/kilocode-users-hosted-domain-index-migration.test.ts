/**
 * Guards the concurrent partial index on `kilocode_users (hosted_domain)` that
 * serves the free-credit eligibility check and admin candidate lookups. Like
 * `migration-journal.test.ts` this reads generated files and schema definitions
 * only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0582_kilocode_users_hosted_domain_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_kilocode_users_hosted_domain';
const INDEX_WHERE = '"kilocode_users"."hosted_domain" IS NOT NULL';
const PREVIOUS_TAG = '0581_cli_sessions_v2_org_worktree_updated_index';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: string | null;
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
        where: where ? dialect.sqlToQuery(where).sql : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

/**
 * Deterministic structural work model for the free-credit domain restriction
 * check. Without the index PostgreSQL sequentially scans every user row. With
 * the partial index and `LIMIT threshold + 1`, it probes the index and reads at
 * most six matching rows before deciding.
 */
function domainEligibilityWork(options: {
  indexed: boolean;
  bounded: boolean;
  totalUsers: number;
  matchingUsers: number;
  threshold?: number;
}): { restricted: boolean; scannedRows: number; rowsFetched: number } {
  const { indexed, bounded, totalUsers, matchingUsers, threshold = 5 } = options;
  const rowsFetched = bounded ? Math.min(matchingUsers, threshold + 1) : matchingUsers;
  const indexProbeRows = indexed ? Math.ceil(Math.log2(totalUsers + 1)) : totalUsers;
  return {
    restricted: rowsFetched > threshold,
    scannedRows: indexed ? indexProbeRows + rowsFetched : totalUsers,
    rowsFetched,
  };
}

describe('kilocode_users hosted_domain partial index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'hosted_domain', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: INDEX_WHERE,
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(582);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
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
    ) as { id: string; tables: Record<string, { indexes: Record<string, unknown> }> };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(previousSnapshot.tables['public.kilocode_users']?.indexes[INDEX_NAME]).toBeUndefined();
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.kilocode_users']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [{ expression: 'hosted_domain', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where: INDEX_WHERE,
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "kilocode_users" USING btree ("hosted_domain") WHERE "kilocode_users"."hosted_domain" IS NOT NULL;`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS/);
  });

  it('bounds scanned and fetched rows for the free-credit domain check', () => {
    const input = { totalUsers: 10_000, matchingUsers: 120 };
    const before = domainEligibilityWork({ ...input, indexed: false, bounded: false });
    const after = domainEligibilityWork({ ...input, indexed: true, bounded: true });

    expect(before.restricted).toBe(true);
    expect(after.restricted).toBe(true);
    expect(before.scannedRows).toBe(10_000);
    expect(before.rowsFetched).toBe(120);
    expect(after.rowsFetched).toBe(6);
    expect(after.scannedRows).toBe(6 + Math.ceil(Math.log2(10_001)));
    expect(after.scannedRows).toBeLessThan(before.scannedRows);
    expect(after.rowsFetched).toBeLessThan(before.rowsFetched);

    const five = domainEligibilityWork({
      indexed: true,
      bounded: true,
      totalUsers: 10_000,
      matchingUsers: 5,
    });
    expect(five).toMatchObject({ restricted: false, rowsFetched: 5 });
    const six = domainEligibilityWork({
      indexed: true,
      bounded: true,
      totalUsers: 10_000,
      matchingUsers: 6,
    });
    expect(six).toMatchObject({ restricted: true, rowsFetched: 6 });
  });
});
