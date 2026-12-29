/**
 * Guards the concurrent composite B-tree index on
 * `impact_referrals ("referrer_user_id", "product", "created_at" DESC NULLS FIRST, "id" DESC NULLS FIRST)`.
 * The admin referrer listing filters by `referrer_user_id` and `product` and
 * pages by `(created_at DESC, id DESC)`. Like `migration-journal.test.ts` this
 * reads generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  detailedIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0616_impact_referrals_referrer_product_created_id_index';
const TABLE_NAME = 'impact_referrals';
const PREVIOUS_TAG = '0615_cli_sessions_v2_worktree_org_verified_pr_updated_index';
const PREVIOUS_WHEN = 1798468464954;
const NEW_INDEX = 'IDX_impact_referrals_referrer_product_created_id';

type ReferralRow = {
  id: string;
  product: string;
  referrer_user_id: string | null;
  created_at: string;
};

/**
 * Deterministic structural work model for the referrer keyset listing. With the
 * composite index, PostgreSQL can seek to `(referrer_user_id, product)` and
 * walk `(created_at DESC, id DESC)` in order, stopping after `limit` rows.
 * Without it, the lookup scans every referral for the referrer, filters by
 * product, and sorts before applying the limit.
 */
function referrerPageWork(
  hasIndex: boolean,
  rows: ReferralRow[],
  referrerUserId: string,
  product: string,
  cursor: { createdAt: string; id: string } | null,
  limit: number
): { workCount: number; page: ReferralRow[] } {
  const matches = rows.filter(row => {
    if (row.referrer_user_id !== referrerUserId || row.product !== product) return false;
    if (!cursor) return true;
    return (
      row.created_at < cursor.createdAt ||
      (row.created_at === cursor.createdAt && row.id < cursor.id)
    );
  });
  matches.sort((a, b) => {
    const byCreated = b.created_at.localeCompare(a.created_at);
    return byCreated !== 0 ? byCreated : b.id.localeCompare(a.id);
  });
  const page = matches.slice(0, limit);
  const referrerRows = hasIndex
    ? page.length
    : rows.filter(row => row.referrer_user_id === referrerUserId).length;
  return { workCount: referrerRows, page };
}

describe('impact_referrals referrer product created id index migration', () => {
  it('declares the concurrent composite index with keyset ordering', () => {
    const indexes = declaredIndexDefinitions(schema.impact_referrals);
    expect(indexes.get(NEW_INDEX)).toEqual({
      columns: ['referrer_user_id', 'product', 'created_at', 'id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });

    const detailed = detailedIndexDefinitions(schema.impact_referrals).get(NEW_INDEX);
    expect(detailed?.columns).toEqual([
      { name: 'referrer_user_id', order: 'asc', nulls: 'last' },
      { name: 'product', order: 'asc', nulls: 'last' },
      { name: 'created_at', order: 'desc', nulls: 'first' },
      { name: 'id', order: 'desc', nulls: 'first' },
    ]);
  });

  it('keeps existing indexes and constraints unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.impact_referrals);
    expect(indexes.get('IDX_impact_referrals_referrer_user_id')).toEqual({
      columns: ['referrer_user_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_impact_referrals_source_touch_id')).toEqual({
      columns: ['source_touch_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });

    const config = getTableConfig(schema.impact_referrals);
    const uniqueConstraint = config.uniqueConstraints.find(
      constraint => constraint.name === 'UQ_impact_referrals_product_referee_user_id'
    );
    expect(uniqueConstraint).toBeDefined();
    expect(uniqueConstraint?.columns.map(column => column.name)).toEqual([
      'product',
      'referee_user_id',
    ]);
  });

  it('links the snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(616);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<unknown>(previous.idx);
    expect(previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[NEW_INDEX]).toBeUndefined();
    const currentSnapshot = readSnapshot<{
      name: string;
      columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
      isUnique: boolean;
      concurrently: boolean;
      method: string;
      with: Record<string, unknown>;
    }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[NEW_INDEX]).toEqual({
      name: NEW_INDEX,
      columns: [
        { expression: 'referrer_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'product', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
        { expression: 'id', isExpression: false, asc: false, nulls: 'first' },
      ],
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

  it('breaks out a retry-safe concurrent build with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${NEW_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${NEW_INDEX}" ON "${TABLE_NAME}" USING btree ("referrer_user_id","product","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);`,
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

  it('bounds keyset pages to the requested rows for a referrer product', () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const rows: ReferralRow[] = Array.from({ length: 50_000 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`,
      product: index % 2 === 0 ? 'kiloclaw' : 'kilo_pass',
      referrer_user_id: `other-${index}`,
      created_at: new Date(base + index * 1000).toISOString(),
    }));
    // Many rows for the referrer across products, including ties on created_at.
    for (let index = 0; index < 5_000; index++) {
      rows[index * 3] = {
        id: `00000000-0000-4000-8000-${(100_000 + index).toString().padStart(12, '0')}`,
        product: 'kiloclaw',
        referrer_user_id: 'referrer-1',
        created_at: new Date(base + (index % 500) * 1000).toISOString(),
      };
    }

    const indexes = detailedIndexDefinitions(schema.impact_referrals);
    const index = indexes.get(NEW_INDEX);
    const hasIndex =
      index?.concurrently === true &&
      index?.unique === false &&
      index?.where === null &&
      index.columns.length === 4 &&
      index.columns[0]?.name === 'referrer_user_id' &&
      index.columns[1]?.name === 'product' &&
      index.columns[2]?.name === 'created_at' &&
      index.columns[2]?.order === 'desc' &&
      index.columns[2]?.nulls === 'first' &&
      index.columns[3]?.name === 'id' &&
      index.columns[3]?.order === 'desc' &&
      index.columns[3]?.nulls === 'first';

    const cursor = {
      createdAt: new Date(base + 400_000).toISOString(),
      id: '00000000-0000-4000-8000-000000000001',
    };
    const indexed = referrerPageWork(hasIndex, rows, 'referrer-1', 'kiloclaw', cursor, 10);
    const unindexed = referrerPageWork(false, rows, 'referrer-1', 'kiloclaw', cursor, 10);

    expect(indexed.page).toEqual(unindexed.page);
    expect(indexed.page).toHaveLength(10);
    expect(indexed.workCount).toBe(indexed.page.length);
    expect(unindexed.workCount).toBe(5_000);
    expect(indexed.workCount).toBeLessThan(unindexed.workCount / 100);
  });
});
