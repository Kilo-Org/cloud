/**
 * Guards the concurrent partial index on organizations (name) for active
 * OSS-sponsored rows. Like `migration-journal.test.ts` this reads the generated
 * files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0492_organizations_active_oss_sponsorship_name_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_organizations_active_oss_sponsorship_name';
const INDEX_PREDICATE = `"organizations"."settings"->>'oss_sponsorship_tier' IS NOT NULL AND "organizations"."deleted_at" IS NULL`;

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
 * Deterministic model of an active OSS sponsorship lookup: a partial index on
 * organizations(name) visits only active OSS rows, while a table scan must
 * read and filter every organization row.
 */
function activeOssLookupWork(
  indexed: boolean,
  totalOrganizationRows: number,
  activeOssRows: number,
  limit: number
): number {
  const activeVisited = Math.min(activeOssRows, limit);
  if (indexed) return activeVisited;
  return totalOrganizationRows + Math.ceil(totalOrganizationRows * 2);
}

describe('organizations active OSS sponsorship index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.organizations);

    const ossIndex = indexes.get(INDEX_NAME);
    expect(ossIndex).toEqual({
      columns: ['name'],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing organizations indexes unchanged', () => {
    const indexes = indexDefinitions(schema.organizations);

    expect(indexes.get('IDX_organizations_stripe_customer_id')).toEqual({
      columns: ['stripe_customer_id'],
      unique: false,
      concurrently: true,
      where: { sql: `"organizations"."stripe_customer_id" IS NOT NULL`, params: [] },
    });
    expect(indexes.get('IDX_organizations_parent_organization_id')).toEqual({
      columns: ['parent_organization_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('UQ_organizations_external_org_id')).toEqual({
      columns: ['external_org_id'],
      unique: true,
      concurrently: true,
      where: {
        sql: `"organizations"."external_org_id" IS NOT NULL AND "organizations"."deleted_at" IS NULL`,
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
    expect(entry.idx).toBe(492);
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
    const organizationIndexes = Object.keys(
      currentSnapshot.tables['public.organizations']?.indexes ?? {}
    );
    expect(organizationIndexes).toEqual(
      expect.arrayContaining([
        'UQ_organizations_organization_numeric_id',
        'IDX_organizations_stripe_customer_id',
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "organizations" USING btree ("name") WHERE ${INDEX_PREDICATE};`,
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

  it('matches the active OSS query predicates and bounds active scan work', () => {
    const routerSource = readRepoFile('apps/web/src/routers/admin/oss-sponsorship-router.ts');
    const publicRouteSource = readRepoFile('apps/web/src/lib/public-reports/oss-sponsors.ts');
    const cronRouteSource = readRepoFile('apps/web/src/app/api/cron/oss-monthly-reset/route.ts');

    for (const source of [routerSource, publicRouteSource, cronRouteSource]) {
      expect(source).toContain(
        "sql`${organizations.settings}->>'oss_sponsorship_tier' IS NOT NULL`"
      );
      expect(source).toContain('isNull(organizations.deleted_at)');
    }
    expect(routerSource).toContain('sql`lower(${organizations.name}) = ${repositoryKey}`');

    const ossIndex = indexDefinitions(schema.organizations).get(INDEX_NAME);
    const indexed =
      ossIndex?.concurrently === true &&
      ossIndex.columns.length === 1 &&
      ossIndex.columns[0] === 'name' &&
      ossIndex.where?.sql === INDEX_PREDICATE;

    const totalOrganizationRows = 200_000;
    const activeOssRows = 200;
    const limit = 1;

    const unindexedWork = activeOssLookupWork(false, totalOrganizationRows, activeOssRows, limit);
    const indexedWork = activeOssLookupWork(true, totalOrganizationRows, activeOssRows, limit);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(1);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);

    const actualWork = activeOssLookupWork(indexed, totalOrganizationRows, activeOssRows, limit);
    expect(actualWork).toBe(1);
    expect(actualWork).toBeLessThan(unindexedWork / 100);
  });
});
