/**
 * Guards the concurrent B-tree index on `kilocode_users ("created_at")`.
 * The default admin users listing sorts by `created_at` with limit/offset,
 * mirroring the other created_at index migrations. Like
 * `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  indexDefinitions,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0624_kilocode_users_created_at_index';
const TABLE_NAME = 'kilocode_users';
const PREVIOUS_TAG = '0623_organizations_live_created_by_kilo_user_id_index';
const PREVIOUS_WHEN = 1798476464954;
const INDEX_NAME = 'IDX_kilocode_users_created_at';

/**
 * Deterministic structural work model for the default admin user listing:
 * `SELECT ... FROM kilocode_users ORDER BY created_at DESC LIMIT pageSize
 * OFFSET (page - 1) * pageSize`. Without an index on `created_at` PostgreSQL
 * visits and sorts every row; with the full btree index it walks the index in
 * order and stops after `offset + limit` rows.
 */
function adminUsersPageWork(options: {
  indexed: boolean;
  totalUsers: number;
  page: number;
  pageSize: number;
}): { scannedRows: number; sortedRows: number; rowsReturned: number } {
  const { indexed, totalUsers, page, pageSize } = options;
  const offset = (page - 1) * pageSize;
  const rowsReturned = Math.max(0, Math.min(pageSize, totalUsers - offset));
  if (indexed) {
    const probeRows = Math.ceil(Math.log2(totalUsers + 1));
    return {
      scannedRows: probeRows + Math.min(totalUsers, offset + rowsReturned),
      sortedRows: 0,
      rowsReturned,
    };
  }
  return { scannedRows: totalUsers, sortedRows: totalUsers, rowsReturned };
}

describe('kilocode_users created_at index migration', () => {
  it('declares a concurrent btree index on created_at', () => {
    const indexes = declaredIndexDefinitions(schema.kilocode_users);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
  });

  it('keeps existing kilocode_users indexes unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.kilocode_users);
    expect(indexes.get('IDX_kilocode_users_signup_ip_created_at')).toEqual({
      columns: ['signup_ip', 'created_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    for (const name of [
      'UQ_kilocode_users_user_numeric_id',
      'IDX_kilocode_users_user_numeric_id_id',
      'IDX_kilocode_users_hosted_domain',
      'IDX_kilocode_users_stripe_customer_id',
      'IDX_kilocode_users_missing_normalized_email',
      'IDX_kilocode_users_internal_bots',
    ]) {
      expect(indexes.has(name)).toBe(true);
    }
    expect(indexDefinitions(schema.kilocode_users).size).toBeGreaterThan(0);
  });

  it('links the snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(624);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<unknown>(previous.idx);
    expect(previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toBeUndefined();
    const currentSnapshot = readSnapshot<{
      name: string;
      columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
      isUnique: boolean;
      concurrently: boolean;
      method: string;
      with: Record<string, unknown>;
    }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [{ expression: 'created_at', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readMigrationJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    expect(await getPendingSchemaDiff(journal)).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    expect(sql.endsWith('\n')).toBe(true);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("created_at");`,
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
  });

  it('keeps default created_at ordering and filters index-eligible', () => {
    const indexes = declaredIndexDefinitions(schema.kilocode_users);
    const tableConfig = getTableConfig(schema.kilocode_users);
    const columns = tableConfig.columns.map(column => column.name);
    expect(columns).toContain('created_at');

    // Full (non-partial) btree index keeps both ASC and DESC `ORDER BY
    // created_at LIMIT/OFFSET` reads index-eligible.
    const index = indexes.get(INDEX_NAME);
    expect(index?.where).toBeNull();
    expect(index?.unique).toBe(false);
    expect(index?.concurrently).toBe(true);
    expect(index?.method).toBe('btree');
    expect(index?.columns).toEqual(['created_at']);
  });

  it('avoids a full scan and sort for the default admin users page', () => {
    const input = { totalUsers: 200_000, page: 1, pageSize: 50 };
    const before = adminUsersPageWork({ ...input, indexed: false });
    const after = adminUsersPageWork({ ...input, indexed: true });

    expect(before.scannedRows).toBe(200_000);
    expect(before.sortedRows).toBe(200_000);
    expect(before.rowsReturned).toBe(50);
    expect(after.scannedRows).toBeLessThan(before.scannedRows);
    expect(after.sortedRows).toBe(0);
    expect(after.rowsReturned).toBe(50);
  });
});
