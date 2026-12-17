/**
 * Guards the concurrent non-partial B-tree index on
 * `bitbucket_code_review_grants (platform_integration_id)`:
 * `IDX_bitbucket_code_review_grants_platform_integration_id`.
 *
 * `bitbucket_code_review_grants` otherwise indexes `platform_integration_id`
 * only through the partial unique index `UQ_bitbucket_code_review_grants_live_integration`
 * (`WHERE revoked_at IS NULL`). PostgreSQL cannot use a partial index for
 * unfiltered `WHERE platform_integration_id = $1` lookups or for `ON DELETE
 * CASCADE` foreign-key checks, so those paths fall back to a sequential scan.
 *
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

const MIGRATION_TAG = '0500_bitbucket_code_review_grants_platform_integration_id_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const TABLE_NAME = 'bitbucket_code_review_grants';
const INDEX_NAME = 'IDX_bitbucket_code_review_grants_platform_integration_id';
const PARTIAL_UNIQUE_INDEX_NAME = 'UQ_bitbucket_code_review_grants_live_integration';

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

type GrantRow = {
  platform_integration_id: string;
  revoked_at: string | null;
};

type IndexDefinition = {
  columns: IndexColumn[];
  where: string | null;
};

/**
 * Deterministic planner model for an unfiltered equality lookup on
 * `platform_integration_id`, used both by grant resolution and by the
 * `ON DELETE CASCADE` check when deleting a `platform_integrations` row.
 * Only an unconditional (non-partial) index leading with
 * `platform_integration_id` can serve the predicate; scanning the heap touches
 * every row.
 */
function lookupWork(index: IndexDefinition | undefined, rows: GrantRow[], integrationId: string) {
  const matchingRows = rows.filter(row => row.platform_integration_id === integrationId).length;
  const usable =
    index !== undefined &&
    index.where === null &&
    index.columns[0]?.name === 'platform_integration_id';
  if (!usable) return { scannedRows: rows.length, indexProbes: 0 };
  return { scannedRows: matchingRows, indexProbes: matchingRows };
}

describe('bitbucket_code_review_grants platform_integration_id index', () => {
  it('declares a non-partial concurrent index on platform_integration_id', () => {
    const indexes = indexDefinitions(schema.bitbucket_code_review_grants);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'platform_integration_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps existing indexes, columns, and cascade foreign keys unchanged', () => {
    const indexes = indexDefinitions(schema.bitbucket_code_review_grants);
    expect(indexes.get('UQ_bitbucket_code_review_grants_grant')).toEqual({
      columns: [{ name: 'grant_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get(PARTIAL_UNIQUE_INDEX_NAME)).toEqual({
      columns: [{ name: 'platform_integration_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: undefined,
      where: `"${TABLE_NAME}"."revoked_at" is null`,
    });
    expect(indexes.get('IDX_bitbucket_code_review_grants_organization')).toEqual({
      columns: [{ name: 'organization_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_bitbucket_code_review_grants_user')).toEqual({
      columns: [{ name: 'kilo_user_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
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

    const platformIntegrationForeignKey = tableConfig.foreignKeys.find(
      foreignKey => foreignKey.reference().foreignTable === schema.platform_integrations
    );
    expect(platformIntegrationForeignKey).toBeDefined();
    if (!platformIntegrationForeignKey) throw new Error('missing platform integration foreign key');
    const platformIntegrationReference = platformIntegrationForeignKey.reference();
    expect(platformIntegrationReference.columns.map(column => column.name)).toEqual([
      'platform_integration_id',
    ]);
    expect(platformIntegrationReference.foreignColumns.map(column => column.name)).toEqual(['id']);
    expect(platformIntegrationForeignKey.onDelete).toBe('cascade');

    const historicalMigration = fs.readFileSync(
      path.join(__dirname, 'migrations', '0429_bitbucket_code_review_grants.sql'),
      'utf-8'
    );
    expect(historicalMigration).not.toContain(INDEX_NAME);
    expect(historicalMigration).toContain(PARTIAL_UNIQUE_INDEX_NAME);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(500);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0499_github_signing_kms');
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
    const grantIndexes = currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes;
    expect(grantIndexes?.[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'platform_integration_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(grantIndexes?.[PARTIAL_UNIQUE_INDEX_NAME]).toEqual({
      name: PARTIAL_UNIQUE_INDEX_NAME,
      columns: [
        { expression: 'platform_integration_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: true,
      where: `"${TABLE_NAME}"."revoked_at" is null`,
      concurrently: false,
      method: 'btree',
      with: {},
    });
    expect(Object.keys(grantIndexes ?? {})).toEqual(
      expect.arrayContaining([
        'UQ_bitbucket_code_review_grants_grant',
        PARTIAL_UNIQUE_INDEX_NAME,
        'IDX_bitbucket_code_review_grants_organization',
        'IDX_bitbucket_code_review_grants_user',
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

  it('breaks out a retry-safe concurrent index build with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("platform_integration_id");`,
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
    expect(sql).not.toContain(PARTIAL_UNIQUE_INDEX_NAME);
  });

  it('serves unfiltered lookups and ON DELETE CASCADE checks with O(k) index work', () => {
    const rows: GrantRow[] = [];
    for (let row = 0; row < 10_000; row++) {
      rows.push({
        platform_integration_id: `integration-${row % 2_000}`,
        revoked_at: row % 4 === 0 ? '2026-01-01T00:00:00Z' : null,
      });
    }
    const integrationId = 'integration-42';
    const matchingRows = rows.filter(row => row.platform_integration_id === integrationId).length;
    expect(matchingRows).toBeGreaterThan(0);

    const indexes = indexDefinitions(schema.bitbucket_code_review_grants);
    const usableIndexNames = [...indexes.entries()]
      .filter(
        ([, index]) =>
          index.columns[0]?.name === 'platform_integration_id' && index.where === null
      )
      .map(([name]) => name);
    expect(usableIndexNames).toEqual([INDEX_NAME]);

    // The partial unique index cannot serve these predicates because it omits
    // revoked rows, so only the unconditional index is usable.
    expect(lookupWork(indexes.get(PARTIAL_UNIQUE_INDEX_NAME), rows, integrationId)).toEqual({
      scannedRows: rows.length,
      indexProbes: 0,
    });
    const indexedWork = lookupWork(indexes.get(INDEX_NAME), rows, integrationId);
    expect(indexedWork).toEqual({
      scannedRows: matchingRows,
      indexProbes: matchingRows,
    });
    expect(indexedWork.scannedRows).toBeLessThan(rows.length / 100);

    const bestWork = Math.min(
      ...[...indexes.values()].map(index => lookupWork(index, rows, integrationId).scannedRows)
    );
    expect(bestWork).toBe(matchingRows);
  });
});
