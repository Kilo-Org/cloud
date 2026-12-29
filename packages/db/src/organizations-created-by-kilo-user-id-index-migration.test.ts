/**
 * Guards the concurrent partial index on organizations (created_by_kilo_user_id)
 * for live organizations. Like `migration-journal.test.ts` this reads the
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import * as schema from './schema';
import {
  detailedIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0622_organizations_live_created_by_kilo_user_id_index';
const INDEX_NAME = 'IDX_organizations_live_created_by_kilo_user_id';
const INDEX_PREDICATE = `"organizations"."deleted_at" IS NULL`;

describe('organizations live created_by_kilo_user_id index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = detailedIndexDefinitions(schema.organizations);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'created_by_kilo_user_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing organizations indexes unchanged', () => {
    const indexes = detailedIndexDefinitions(schema.organizations);

    expect(indexes.get('UQ_organizations_live_sales_demo_per_owner')).toEqual({
      columns: [{ name: 'created_by_kilo_user_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: undefined,
      where: {
        sql: `("organizations"."settings"->>'is_sales_demo')::boolean = true AND "organizations"."deleted_at" IS NULL`,
        params: [],
      },
    });
    expect(indexes.get('IDX_organizations_parent_organization_id')).toEqual({
      columns: [{ name: 'parent_organization_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_organizations_live_enterprise_id')).toEqual({
      columns: [{ name: 'id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: {
        sql: `"organizations"."plan" = 'enterprise' AND "organizations"."deleted_at" IS NULL`,
        params: [],
      },
    });
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(622);
    expect(entry.when).toBeGreaterThan(1798474464954);

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot<{
      name: string;
      columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
      isUnique: boolean;
      where: string;
      concurrently: boolean;
      method: string;
      with: Record<string, unknown>;
    }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.organizations']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        {
          expression: 'created_by_kilo_user_id',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where: INDEX_PREDICATE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readMigrationJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    const pending = await getPendingSchemaDiff(journal);
    expect(pending).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "organizations" USING btree ("created_by_kilo_user_id") WHERE ${INDEX_PREDICATE};`,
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
});
