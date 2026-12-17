/**
 * Guards the concurrent non-partial owner indexes on
 * `claude_billing_connections(kilo_user_id)` and
 * `claude_billing_connections(organization_id)`. The partial unique indexes on
 * this table exclude `status = 'removed'`, so PostgreSQL cannot use them for
 * owner lookups without a status predicate. Like `migration-journal.test.ts`
 * this reads the generated files and schema definitions only, so it runs
 * without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0488_claude_billing_connections_owner_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

function findIndexDefinition(table: PgTable, name: string) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const index = config.indexes.find(candidate => candidate.config.name === name);
  if (!index) return null;
  const where = index.config.where;
  return {
    columns: index.config.columns.map(column => (column as { name: string }).name),
    unique: index.config.unique,
    concurrently: index.config.concurrently,
    where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
  };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

describe('claude_billing_connections owner indexes', () => {
  it('declares both owner indexes as non-partial concurrent in the schema', () => {
    const kiloUser = findIndexDefinition(
      schema.claude_billing_connections,
      'IDX_claude_billing_connections_kilo_user_id'
    );
    expect(kiloUser).toEqual({
      columns: ['kilo_user_id'],
      unique: false,
      concurrently: true,
      where: null,
    });

    const organization = findIndexDefinition(
      schema.claude_billing_connections,
      'IDX_claude_billing_connections_organization_id'
    );
    expect(organization).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the existing unique indexes, constraints, and checks unchanged', () => {
    const config = getTableConfig(schema.claude_billing_connections);
    expect(config.indexes.map(index => index.config.name)).toEqual([
      'UQ_claude_billing_connections_personal',
      'UQ_claude_billing_connections_org_member',
      'UQ_claude_billing_connections_shared_services',
      'IDX_claude_billing_connections_kilo_user_id',
      'IDX_claude_billing_connections_organization_id',
    ]);
    expect(config.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_claude_billing_connections_user_profile_id',
    ]);
    expect(config.checks.map(check => check.name)).toEqual([
      'claude_billing_connections_status_check',
      'claude_billing_connections_owner_check',
    ]);

    for (const name of [
      'UQ_claude_billing_connections_personal',
      'UQ_claude_billing_connections_org_member',
      'UQ_claude_billing_connections_shared_services',
    ]) {
      const index = findIndexDefinition(schema.claude_billing_connections, name);
      expect(index?.unique).toBe(true);
      expect(index?.concurrently).toBe(true);
      expect(index?.where?.sql).toContain(`"status" <> 'removed'`);
    }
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_claude_billing_connections_kilo_user_id";',
      'CREATE INDEX CONCURRENTLY "IDX_claude_billing_connections_kilo_user_id" ON "claude_billing_connections" USING btree ("kilo_user_id");',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_claude_billing_connections_organization_id";',
      'CREATE INDEX CONCURRENTLY "IDX_claude_billing_connections_organization_id" ON "claude_billing_connections" USING btree ("organization_id");',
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
});
