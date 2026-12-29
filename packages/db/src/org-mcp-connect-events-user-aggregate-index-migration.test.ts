/**
 * Guards the covering index for organization MCP guardrail connection-user
 * aggregates. Like `migration-journal.test.ts`, this reads generated files and
 * schema definitions only, so it runs without a database.
 */
import { expect, it } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0638_org_mcp_connect_events_user_aggregate_index';
const INDEX_NAME = 'IDX_org_mcp_connect_events_org_identity_dec_client_user_created';
const TABLE_NAME = 'organization_mcp_connect_events';

it('adds the covering connection-user index with a retry-safe concurrent migration', async () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations', `${MIGRATION_TAG}.sql`),
    'utf8'
  );
  expect(migration.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
    `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("organization_id","identity_key","decision","client","kilo_user_id","created_at");`,
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const tableConfig = getTableConfig(schema.organization_mcp_connect_events);
  const index = tableConfig.indexes.find(candidate => candidate.config.name === INDEX_NAME);
  expect(index).toBeDefined();
  if (!index) throw new Error(`missing ${INDEX_NAME}`);
  expect(index.config.concurrently).toBe(true);
  expect(index.config.unique).toBe(false);
  expect(index.config.where).toBeUndefined();
  expect(index.config.columns.map(column => (column as { name?: unknown }).name)).toEqual([
    'organization_id',
    'identity_key',
    'decision',
    'client',
    'kilo_user_id',
    'created_at',
  ]);

  const migrationsDir = path.join(__dirname, 'migrations');
  const journal = JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(638);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '0637_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '0638_snapshot.json'), 'utf8')
  ) as {
    id: string;
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toMatchObject({
    columns: [
      'organization_id',
      'identity_key',
      'decision',
      'client',
      'kilo_user_id',
      'created_at',
    ].map(column => ({
      expression: column,
      isExpression: false,
      asc: true,
      nulls: 'last',
    })),
    isUnique: false,
    concurrently: true,
  });

  // The latest snapshot must match the schema declarations exactly.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument -- drizzle-kit API types
  const currentSchema = generateDrizzleJson(schema, currentSnapshot.id);
  const statements = await generateMigration(currentSnapshot, currentSchema);
  expect(statements).toEqual([]);
});
