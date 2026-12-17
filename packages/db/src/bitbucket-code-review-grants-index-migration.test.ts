/**
 * Guards the concurrent unconditional index for unfiltered
 * `bitbucket_code_review_grants.platform_integration_id` lookups:
 * `IDX_bitbucket_code_review_grants_platform_integration_id` on
 * `bitbucket_code_review_grants (platform_integration_id)`.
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

const MIGRATION_TAG = '0495_bitbucket_code_review_grants_platform_integration_id_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_bitbucket_code_review_grants_platform_integration_id';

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

/**
 * Counts the work a planner does for an unfiltered
 * `WHERE platform_integration_id = $1`. Only an index whose leading column is
 * `platform_integration_id` and which has no partial predicate can serve the
 * query; otherwise PostgreSQL scans the whole table.
 */
function planUnfilteredIntegrationLookup(
  index: { columns: IndexColumn[]; where: string | null },
  rows: GrantRow[],
  integrationId: string
) {
  if (index.columns[0]?.name !== 'platform_integration_id' || index.where !== null) {
    return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
  }
  const matching = rows.filter(row => row.platform_integration_id === integrationId);
  return { indexProbes: matching.length, heapFetches: matching.length, total: matching.length };
}

describe('bitbucket code review grants platform_integration_id index', () => {
  it('declares the concurrent unconditional index on platform_integration_id', () => {
    const indexes = indexDefinitions(schema.bitbucket_code_review_grants);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'platform_integration_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps every existing index unchanged', () => {
    const indexes = indexDefinitions(schema.bitbucket_code_review_grants);
    expect([...indexes.keys()]).toEqual([
      'UQ_bitbucket_code_review_grants_grant',
      'UQ_bitbucket_code_review_grants_live_integration',
      'IDX_bitbucket_code_review_grants_organization',
      'IDX_bitbucket_code_review_grants_user',
      INDEX_NAME,
    ]);

    expect(indexes.get('UQ_bitbucket_code_review_grants_grant')).toEqual({
      columns: [{ name: 'grant_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('UQ_bitbucket_code_review_grants_live_integration')).toEqual({
      columns: [{ name: 'platform_integration_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: undefined,
      where: `"bitbucket_code_review_grants"."revoked_at" is null`,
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
      currentSnapshot.tables['public.bitbucket_code_review_grants']?.indexes[INDEX_NAME]
    ).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'platform_integration_id', isExpression: false, asc: true, nulls: 'last' },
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

  it('serves unfiltered platform_integration_id lookups via the unconditional index, not a sequential scan', () => {
    const rows: GrantRow[] = [];
    for (let integration = 0; integration < 10; integration++) {
      for (let grant = 0; grant < 500; grant++) {
        rows.push({
          platform_integration_id: `integration-${integration}`,
          revoked_at: grant === 499 ? '2026-01-01T00:00:00Z' : null,
        });
      }
    }

    const indexes = indexDefinitions(schema.bitbucket_code_review_grants);
    const unconditional = indexes.get(INDEX_NAME);
    const partial = indexes.get('UQ_bitbucket_code_review_grants_live_integration');
    if (!unconditional || !partial) throw new Error('missing bitbucket code review grants index');

    expect(rows).toHaveLength(5000);
    expect(planUnfilteredIntegrationLookup(unconditional, rows, 'integration-3')).toEqual({
      indexProbes: 500,
      heapFetches: 500,
      total: 500,
    });
    expect(planUnfilteredIntegrationLookup(partial, rows, 'integration-3')).toEqual({
      indexProbes: 0,
      heapFetches: 5000,
      total: 5000,
    });

    const usableIndexes = [...indexes.entries()].filter(
      ([, index]) => index.columns[0]?.name === 'platform_integration_id' && index.where === null
    );
    const best = Math.min(
      ...indexes
        .values()
        .map(index => planUnfilteredIntegrationLookup(index, rows, 'integration-3').total)
    );
    expect(usableIndexes.map(([name]) => name)).toEqual([INDEX_NAME]);
    expect(best).toBeLessThan(rows.length / 5);
  });
});
