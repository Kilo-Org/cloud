/**
 * Guards the non-partial concurrent B-tree index on `bitbucket_code_review_grants`:
 * `IDX_bitbucket_code_review_grants_platform_integration` on `(platform_integration_id)`.
 * Unfiltered grant lookups by `platform_integration_id` and `ON DELETE CASCADE`
 * foreign-key checks from `platform_integrations` cannot use the partial unique index
 * `UQ_bitbucket_code_review_grants_live_integration` (`WHERE revoked_at IS NULL`), so
 * without this index both perform sequential scans over the whole table.
 * Like `migration-journal.test.ts` this reads generated files and schema definitions only,
 * so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0536_bitbucket_code_review_grants_platform_integration_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_bitbucket_code_review_grants_platform_integration';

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

type GrantRow = {
  id: string;
  platform_integration_id: string;
  revoked_at: string | null;
};

function hasPlatformIntegrationIndex(indexes: Map<string, DeclaredIndex>): boolean {
  const index = indexes.get(INDEX_NAME);
  return (
    index !== undefined &&
    index.concurrently === true &&
    index.unique === false &&
    index.method === 'btree' &&
    index.columns.length === 1 &&
    index.columns[0] === 'platform_integration_id' &&
    index.where === null
  );
}

/**
 * Deterministic structural work model for an unfiltered grant lookup by
 * `platform_integration_id` and the equivalent FK cascade probe. A non-partial
 * B-tree index returns matching rows without visiting unrelated grants. Without
 * it (or if it were partial, which cannot serve unfiltered predicates) the whole
 * table is scanned.
 */
function lookupWork(
  indexes: Map<string, DeclaredIndex>,
  rows: GrantRow[],
  platformIntegrationId: string
): number {
  const matching = rows.filter(row => row.platform_integration_id === platformIntegrationId).length;
  return hasPlatformIntegrationIndex(indexes) ? matching : rows.length + matching;
}

describe('bitbucket_code_review_grants platform_integration_id index migration', () => {
  it('declares the non-partial concurrent btree index', () => {
    const indexes = indexDefinitions(schema.bitbucket_code_review_grants);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['platform_integration_id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
  });

  it('keeps every existing column, foreign key, and index unchanged', () => {
    const indexes = indexDefinitions(schema.bitbucket_code_review_grants);
    expect(indexes.get('UQ_bitbucket_code_review_grants_grant')).toEqual({
      columns: ['grant_id'],
      unique: true,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('UQ_bitbucket_code_review_grants_live_integration')).toEqual({
      columns: ['platform_integration_id'],
      unique: true,
      concurrently: false,
      method: 'btree',
      where: {
        sql: '"bitbucket_code_review_grants"."revoked_at" is null',
        params: [],
      },
    });
    expect(indexes.get('IDX_bitbucket_code_review_grants_organization')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_bitbucket_code_review_grants_user')).toEqual({
      columns: ['kilo_user_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });

    const tableConfig = getTableConfig(schema.bitbucket_code_review_grants);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'id',
      'grant_id',
      'organization_id',
      'platform_integration_id',
      'workspace_uuid',
      'kilo_user_id',
      'created_at',
      'revoked_at',
    ]);
    expect(tableConfig.foreignKeys).toHaveLength(3);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(536);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0535_web_browser_continuations_retirement_due_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(
      currentSnapshot.tables['public.bitbucket_code_review_grants']?.indexes[INDEX_NAME]
    ).toEqual({
      name: INDEX_NAME,
      columns: [
        {
          expression: 'platform_integration_id',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
      ],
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "bitbucket_code_review_grants" USING btree ("platform_integration_id");`,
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

  it('looks up grants by platform_integration_id without scanning unrelated rows', () => {
    const rows: GrantRow[] = Array.from({ length: 50_000 }, (_, index) => ({
      id: `grant-${index}`,
      platform_integration_id: `integration-${index}`,
      revoked_at: index % 3 === 0 ? '2026-01-01T00:00:00.000Z' : null,
    }));
    rows.push(
      { id: 'target-live', platform_integration_id: 'target', revoked_at: null },
      {
        id: 'target-revoked',
        platform_integration_id: 'target',
        revoked_at: '2025-06-01T00:00:00.000Z',
      }
    );

    const indexes = indexDefinitions(schema.bitbucket_code_review_grants);
    const indexed = lookupWork(indexes, rows, 'target');
    const unindexed = lookupWork(new Map(), rows, 'target');

    expect(indexed).toBe(2);
    expect(unindexed).toBe(rows.length + 2);
    expect(indexed).toBeLessThan(unindexed / 1000);
  });
});
