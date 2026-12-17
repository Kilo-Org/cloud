/**
 * Guards the non-partial concurrent B-tree index for `bitbucket_code_review_grants`
 * rows looked up by `platform_integration_id`, including revoked rows:
 * `IDX_bitbucket_code_review_grants_platform_integration_id` on
 * `bitbucket_code_review_grants (platform_integration_id)`.
 * The partial unique index `UQ_bitbucket_code_review_grants_live_integration`
 * and every existing foreign key must stay intact. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0497_bitbucket_code_review_grants_platform_integration_id_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_bitbucket_code_review_grants_platform_integration_id';
const LIVE_UNIQUE_INDEX_NAME = 'UQ_bitbucket_code_review_grants_live_integration';
const GRANT_UNIQUE_INDEX_NAME = 'UQ_bitbucket_code_review_grants_grant';
const ORGANIZATION_INDEX_NAME = 'IDX_bitbucket_code_review_grants_organization';
const USER_INDEX_NAME = 'IDX_bitbucket_code_review_grants_user';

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
          concurrently: index.config.concurrently ?? false,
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
  id: string;
  platform_integration_id: string;
  revoked_at: string | null;
};

/**
 * Counts the work a planner does for an unfiltered equality lookup or an
 * `ON DELETE CASCADE` check on `platform_integration_id`. Only a non-partial
 * index leading with `platform_integration_id` can serve queries that also
 * inspect revoked rows; otherwise the planner scans the whole table.
 */
function planGrantLookup(
  index: { columns: IndexColumn[]; where: string | null },
  rows: GrantRow[],
  platformIntegrationId: string
) {
  if (index.columns[0]?.name !== 'platform_integration_id' || index.where !== null) {
    return { indexProbes: 0, scannedRows: rows.length, total: rows.length };
  }
  const matching = rows.filter(row => row.platform_integration_id === platformIntegrationId);
  return { indexProbes: matching.length, scannedRows: 0, total: matching.length };
}

describe('bitbucket_code_review_grants platform_integration_id index', () => {
  it('declares the concurrent non-partial index on platform_integration_id', () => {
    const indexes = indexDefinitions(schema.bitbucket_code_review_grants);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'platform_integration_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the existing indexes, columns, and cascading foreign keys unchanged', () => {
    const indexes = indexDefinitions(schema.bitbucket_code_review_grants);
    expect(indexes.get(LIVE_UNIQUE_INDEX_NAME)).toEqual({
      columns: [{ name: 'platform_integration_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: false,
      where: '"bitbucket_code_review_grants"."revoked_at" is null',
    });
    expect(indexes.get(GRANT_UNIQUE_INDEX_NAME)).toEqual({
      columns: [{ name: 'grant_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: false,
      where: null,
    });
    expect(indexes.get(ORGANIZATION_INDEX_NAME)).toEqual({
      columns: [{ name: 'organization_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: false,
      where: null,
    });
    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: [{ name: 'kilo_user_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: false,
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

    const cascadingTargets = tableConfig.foreignKeys.map(foreignKey => {
      const reference = foreignKey.reference();
      return {
        columns: reference.columns.map(column => column.name),
        foreignColumns: reference.foreignColumns.map(column => column.name),
        onDelete: foreignKey.onDelete,
      };
    });
    expect(cascadingTargets).toEqual(
      expect.arrayContaining([
        {
          columns: ['organization_id'],
          foreignColumns: ['id'],
          onDelete: 'cascade',
        },
        {
          columns: ['platform_integration_id'],
          foreignColumns: ['id'],
          onDelete: 'cascade',
        },
        {
          columns: ['kilo_user_id'],
          foreignColumns: ['id'],
          onDelete: 'cascade',
        },
      ])
    );
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(497);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0496_kilocode_users_user_numeric_id_covering_index');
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
      tables: Record<
        string,
        {
          indexes: Record<string, unknown>;
          foreignKeys: Record<string, { onDelete: string }>;
        }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const table = currentSnapshot.tables['public.bitbucket_code_review_grants'];
    expect(table?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'platform_integration_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(table?.indexes[LIVE_UNIQUE_INDEX_NAME]).toEqual({
      name: LIVE_UNIQUE_INDEX_NAME,
      columns: [
        { expression: 'platform_integration_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: true,
      where: '"bitbucket_code_review_grants"."revoked_at" is null',
      concurrently: false,
      method: 'btree',
      with: {},
    });
    expect(
      table?.foreignKeys[
        'bitbucket_code_review_grants_platform_integration_id_platform_integrations_id_fk'
      ]?.onDelete
    ).toBe('cascade');
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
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
    expect(sql).not.toContain(LIVE_UNIQUE_INDEX_NAME);
  });

  it('serves unfiltered platform_integration_id lookups in O(matches) work', () => {
    const rows: GrantRow[] = [];
    const targetIntegration = 'integration-target';
    for (let index = 0; index < 5000; index++) {
      rows.push({
        id: `other-${index}`,
        platform_integration_id: `integration-${index % 200}`,
        revoked_at: index % 2 === 0 ? '2026-01-01T00:00:00Z' : null,
      });
    }
    rows.push({
      id: 'target-live',
      platform_integration_id: targetIntegration,
      revoked_at: null,
    });
    rows.push({
      id: 'target-revoked-1',
      platform_integration_id: targetIntegration,
      revoked_at: '2026-01-01T00:00:00Z',
    });
    rows.push({
      id: 'target-revoked-2',
      platform_integration_id: targetIntegration,
      revoked_at: '2026-02-01T00:00:00Z',
    });

    const indexes = indexDefinitions(schema.bitbucket_code_review_grants);
    const liveUnique = indexes.get(LIVE_UNIQUE_INDEX_NAME);
    const unconditional = indexes.get(INDEX_NAME);
    if (!liveUnique || !unconditional) {
      throw new Error('missing bitbucket_code_review_grants index');
    }

    expect(planGrantLookup(liveUnique, rows, targetIntegration)).toEqual({
      indexProbes: 0,
      scannedRows: 5003,
      total: 5003,
    });
    expect(planGrantLookup(unconditional, rows, targetIntegration)).toEqual({
      indexProbes: 3,
      scannedRows: 0,
      total: 3,
    });

    const usableIndexes = [...indexes.entries()].filter(
      ([, index]) => index.columns[0]?.name === 'platform_integration_id' && index.where === null
    );
    expect(usableIndexes.map(([name]) => name)).toEqual([INDEX_NAME]);
    const bestWork = Math.min(
      ...[...indexes.values()].map(index => planGrantLookup(index, rows, targetIntegration).total)
    );
    expect(bestWork).toBe(3);
    expect(bestWork).toBeLessThan(rows.length);
  });
});
