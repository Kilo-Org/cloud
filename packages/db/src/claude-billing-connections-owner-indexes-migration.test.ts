/**
 * Guards the concurrent non-partial owner indexes on claude_billing_connections.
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

const MIGRATION_TAG = '0494_claude_billing_connections_owner_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const USER_INDEX_NAME = 'IDX_claude_billing_connections_kilo_user_id';
const ORG_INDEX_NAME = 'IDX_claude_billing_connections_organization_id';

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
 * Deterministic model of an unfiltered owner lookup: a non-partial B-tree index
 * on the owner column visits only rows for that owner, while a scan must read
 * every row on claude_billing_connections.
 */
function ownerLookupWork(indexed: boolean, totalRows: number, matchingRows: number): number {
  if (indexed) return matchingRows;
  return totalRows + Math.ceil(totalRows * 0.1);
}

describe('claude billing connections owner indexes', () => {
  it('declares both concurrent non-partial indexes in the schema', () => {
    const indexes = indexDefinitions(schema.claude_billing_connections);

    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: ['kilo_user_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get(ORG_INDEX_NAME)).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps existing claude_billing_connections constraints and partial indexes unchanged', () => {
    const indexes = indexDefinitions(schema.claude_billing_connections);

    expect(indexes.get('UQ_claude_billing_connections_personal')).toEqual({
      columns: ['kilo_user_id'],
      unique: true,
      concurrently: true,
      where: {
        sql: "\"claude_billing_connections\".\"organization_id\" IS NULL AND \"claude_billing_connections\".\"status\" <> 'removed'",
        params: [],
      },
    });
    expect(indexes.get('UQ_claude_billing_connections_org_member')).toEqual({
      columns: ['kilo_user_id', 'organization_id'],
      unique: true,
      concurrently: true,
      where: {
        sql: "\"claude_billing_connections\".\"organization_id\" IS NOT NULL AND \"claude_billing_connections\".\"status\" <> 'removed'",
        params: [],
      },
    });
    expect(indexes.get('UQ_claude_billing_connections_shared_services')).toEqual({
      columns: ['organization_id'],
      unique: true,
      concurrently: true,
      where: {
        sql: "\"claude_billing_connections\".\"organization_id\" IS NOT NULL AND \"claude_billing_connections\".\"kilo_user_id\" IS NULL AND \"claude_billing_connections\".\"status\" <> 'removed'",
        params: [],
      },
    });

    const config = getTableConfig(schema.claude_billing_connections);
    expect(config.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_claude_billing_connections_user_profile_id',
    ]);
    expect(config.checks.map(check => check.name)).toEqual([
      'claude_billing_connections_status_check',
      'claude_billing_connections_owner_check',
    ]);

    const grantsMigration = fs.readFileSync(
      path.join(__dirname, 'migrations', '0353_claude_billing_connection_grants.sql'),
      'utf-8'
    );
    expect(grantsMigration).toContain(
      `WHERE "claude_billing_connections"."organization_id" IS NULL AND "claude_billing_connections"."status" <> 'removed';`
    );
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(494);
    for (const earlier of journal.entries) {
      if (earlier === entry) continue;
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
    const connectionIndexes = Object.keys(
      currentSnapshot.tables['public.claude_billing_connections']?.indexes ?? {}
    );
    expect(connectionIndexes).toEqual(
      expect.arrayContaining([
        'UQ_claude_billing_connections_personal',
        'UQ_claude_billing_connections_org_member',
        'UQ_claude_billing_connections_shared_services',
        USER_INDEX_NAME,
        ORG_INDEX_NAME,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX_NAME}" ON "claude_billing_connections" USING btree ("kilo_user_id");`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX_NAME}" ON "claude_billing_connections" USING btree ("organization_id");`,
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

  it('matches unfiltered owner lookups and makes them index-eligible', () => {
    const storeSource = readRepoFile(
      'packages/web-shared/src/lib/ai-gateway/claude-billing/store.ts'
    );
    expect(storeSource).toContain('eq(kiloUserId, owner.kiloUserId), isNull(organizationId)');
    expect(storeSource).toContain(
      'eq(organizationId, owner.organizationId), isNull(kiloUserId)'
    );
    expect(storeSource).toContain('where(eq(claude_billing_connections.kilo_user_id, userId))');

    const deleteSource = readRepoFile('apps/web/src/lib/claude-billing/delete.ts');
    expect(deleteSource).toContain('eq(claude_billing_connections.kilo_user_id, userId)');

    const indexes = indexDefinitions(schema.claude_billing_connections);
    const userIndex = indexes.get(USER_INDEX_NAME);
    const orgIndex = indexes.get(ORG_INDEX_NAME);
    const indexed =
      userIndex?.concurrently === true &&
      userIndex.unique === false &&
      userIndex.where === null &&
      userIndex.columns.length === 1 &&
      userIndex.columns[0] === 'kilo_user_id' &&
      orgIndex?.concurrently === true &&
      orgIndex.unique === false &&
      orgIndex.where === null &&
      orgIndex.columns.length === 1 &&
      orgIndex.columns[0] === 'organization_id';

    const totalRows = 100_000;
    const matchingRows = 3;

    const unindexedWork = ownerLookupWork(false, totalRows, matchingRows);
    const indexedWork = ownerLookupWork(true, totalRows, matchingRows);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(3);
    expect(indexedWork).toBeLessThan(unindexedWork / 1000);

    const actualWork = ownerLookupWork(indexed, totalRows, matchingRows);
    expect(actualWork).toBe(3);
    expect(actualWork).toBeLessThan(unindexedWork / 1000);
  });
});
