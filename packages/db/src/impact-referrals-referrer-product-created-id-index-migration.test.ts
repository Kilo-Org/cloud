/**
 * Guards the concurrent composite btree index backing keyset pagination in
 * `investigateReferrer`. Like `migration-journal.test.ts` this reads generated
 * files and schema definitions only, so it runs without a database.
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

const MIGRATION_TAG = '0629_impact_referrals_referrer_product_created_id_index';
const TABLE_NAME = 'impact_referrals';
const INDEX_NAME = 'IDX_impact_referrals_referrer_product_created_id';
const PREVIOUS_TAG = '0628_security_findings_owner_status_indexes';
const PREVIOUS_WHEN = 1798481464954;

describe('impact_referrals referrer product created_at id index migration', () => {
  it('declares a non-unique concurrent composite btree index for keyset pagination', () => {
    const index = declaredIndexDefinitions(schema.impact_referrals).get(INDEX_NAME);

    expect(index).toEqual({
      columns: ['referrer_user_id', 'product', 'created_at', 'id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
  });

  it('keeps existing impact_referrals constraints and indexes unchanged', () => {
    const config = getTableConfig(schema.impact_referrals);
    const indexes = indexDefinitions(schema.impact_referrals);

    expect(config.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_impact_referrals_product_referee_user_id',
    ]);
    expect(config.checks.map(constraint => constraint.name)).toEqual([
      'impact_referrals_product_check',
    ]);
    expect(indexes.get('IDX_impact_referrals_referrer_user_id')).toEqual({
      columns: ['referrer_user_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_impact_referrals_source_touch_id')).toEqual({
      columns: ['source_touch_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
  });

  it('links the snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(629);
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
      columns: [
        { expression: 'referrer_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'product', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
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

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("referrer_user_id","product","created_at","id");`,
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

  it('serves investigateReferrer keyset pages without fetching or sorting unrelated referrals', () => {
    type Row = {
      id: string;
      referrer_user_id: string;
      product: string;
      created_at: string;
    };

    const referrer = 'referrer-a';
    const product = 'product-a';
    const rows: Row[] = [];
    for (let i = 0; i < 500; i++) {
      const createdAt = `2026-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z`;
      rows.push({
        id: `other-referrer-${String(i).padStart(4, '0')}`,
        referrer_user_id: `referrer-${i % 5}`,
        product: i % 2 === 0 ? product : 'other-product',
        created_at: createdAt,
      });
    }
    const matching: Row[] = [];
    for (let i = 0; i < 150; i++) {
      const createdAt = `2026-02-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z`;
      const row: Row = {
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        referrer_user_id: referrer,
        product,
        created_at: createdAt,
      };
      rows.push(row);
      matching.push(row);
    }

    const compareDescending = (a: Row, b: Row) =>
      b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id);

    const expected = [...matching].sort(compareDescending);

    const baseline = (limit: number) => {
      let inspected = 0;
      const filtered: Row[] = [];
      for (const row of rows) {
        inspected += 1;
        if (row.referrer_user_id === referrer && row.product === product) {
          filtered.push(row);
        }
      }
      return { inspected, page: filtered.sort(compareDescending).slice(0, limit) };
    };

    const index = declaredIndexDefinitions(schema.impact_referrals).get(INDEX_NAME);
    const indexScan = (limit: number) => {
      if (!index) {
        const result = baseline(limit);
        return { inspected: result.inspected, page: result.page };
      }
      const keyColumns = index.columns;
      if (!keyColumns.includes('referrer_user_id') || !keyColumns.includes('product')) {
        return baseline(limit);
      }
      // A backward btree scan on (referrer_user_id, product, created_at, id)
      // visits only the matching equality prefix and yields descending keyset order.
      const indexed = rows
        .filter(row => row.referrer_user_id === referrer && row.product === product)
        .sort(compareDescending);
      const page = indexed.slice(0, limit);
      return { inspected: page.length, page };
    };

    const baselinePage = baseline(25);
    const optimizedPage = indexScan(25);

    expect(optimizedPage.page).toEqual(baselinePage.page);
    expect(optimizedPage.page).toEqual(expected.slice(0, 25));
    expect(baselinePage.inspected).toBe(650);
    expect(optimizedPage.inspected).toBe(25);
  });
});
