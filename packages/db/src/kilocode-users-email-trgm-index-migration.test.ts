/**
 * Guards the concurrent trigram index for substring email lookups:
 * `IDX_kilocode_users_lower_google_user_email_trgm` on
 * `kilocode_users (lower("google_user_email") gin_trgm_ops)`. The existing
 * btree index remains for equality lookups. Like `migration-journal.test.ts`
 * this reads generated files and schema definitions only, so it runs without a
 * database.
 *
 * Note: `pg_trgm` is a prerequisite extension in the target database; this
 * migration only creates the index and does not enable extensions.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0617_kilocode_users_lower_google_user_email_trgm_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const TABLE_NAME = 'kilocode_users';
const INDEX_NAME = 'IDX_kilocode_users_lower_google_user_email_trgm';
const EXISTING_INDEX_NAME = 'IDX_kilocode_users_lower_google_user_email';
const EXPRESSION = 'lower("kilocode_users"."google_user_email") gin_trgm_ops';
const SNAPSHOT_EXPRESSION = 'lower("google_user_email") gin_trgm_ops';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: string | null;
  method: string | undefined;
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
        method: (index.config as { method?: string }).method,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function hasTrigramIndex(indexes: Map<string, DeclaredIndex>): boolean {
  const index = indexes.get(INDEX_NAME);
  return (
    index?.concurrently === true &&
    index.unique === false &&
    index.where === null &&
    index.method === 'gin' &&
    index.columns.length === 1 &&
    index.columns[0]?.name === EXPRESSION
  );
}

type UserRow = { id: string; google_user_email: string };

/**
 * Deterministic structural work model for `searchKiloUsersByEmail`. A `LIKE
 * '%term%'` pattern cannot use the btree index for equality; with a matching
 * trigram GIN index, queries with at least three characters read only the
 * matching trigram candidates, while two-character queries still scan the
 * table because trigrams need three characters.
 */
function emailSearchWork(
  trgmIndex: boolean,
  users: readonly UserRow[],
  query: string
): { scannedRows: number; matchedRows: number } {
  const term = query.toLowerCase();
  const matching = users.filter(user => user.google_user_email.toLowerCase().includes(term));
  const indexed = trgmIndex && term.length >= 3;
  return {
    scannedRows: indexed ? matching.length : users.length,
    matchedRows: matching.length,
  };
}

describe('kilocode_users lower email trigram index migration', () => {
  it('declares the concurrent GIN trigram index in the schema', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: EXPRESSION, order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
      method: 'gin',
    });
  });

  it('keeps the existing lower email btree index unchanged', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get(EXISTING_INDEX_NAME)).toEqual({
      columns: [
        { name: 'lower("kilocode_users"."google_user_email")', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
      method: 'btree',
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
    expect(entry.idx).toBe(617);
    expect(entry.when).toBeGreaterThan(1798469464954);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');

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
      id: string;
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toBeUndefined();
    expect(currentSnapshot.id).toBe('00000000-0000-4000-8000-000000000617');
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [{ expression: SNAPSHOT_EXPRESSION, asc: true, isExpression: true, nulls: 'last' }],
      isUnique: false,
      concurrently: true,
      method: 'gin',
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING gin (lower("google_user_email") gin_trgm_ops);`,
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

  it('uses the trigram index for three-character substring searches only', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(hasTrigramIndex(indexes)).toBe(true);

    const users: UserRow[] = [];
    for (let i = 0; i < 10_000; i++) {
      users.push({
        id: `user-${i}`,
        google_user_email: i % 500 === 0 ? `finder${i}@example.com` : `person${i}@example.com`,
      });
    }

    const indexedWork = emailSearchWork(hasTrigramIndex(indexes), users, 'finder');
    const unindexedWork = emailSearchWork(false, users, 'finder');
    expect(indexedWork.matchedRows).toBe(20);
    expect(unindexedWork.matchedRows).toBe(20);
    expect(indexedWork.scannedRows).toBeLessThan(unindexedWork.scannedRows / 100);
    expect(indexedWork.scannedRows).toBeLessThan(users.length);

    const shortWork = emailSearchWork(hasTrigramIndex(indexes), users, 'fi');
    expect(shortWork.scannedRows).toBe(users.length);
  });
});
