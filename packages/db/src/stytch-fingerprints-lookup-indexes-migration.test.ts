/**
 * Guards the concurrent B-tree lookup indexes on `stytch_fingerprints`:
 * `idx_browser_fingerprint` on `("browser_fingerprint")` and
 * `idx_network_fingerprint` on `("network_fingerprint")`. These bring lookup
 * indexing into parity with the existing visitor and hardware fingerprint
 * indexes so parameterized equality predicates can use an index scan. Like
 * `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0611_stytch_fingerprints_lookup_indexes';
const TABLE_NAME = 'stytch_fingerprints';
const PREVIOUS_TAG = '0610_code_indexing_manifest_manifest_agg_index';
const PREVIOUS_WHEN = 1798463464954;
const BROWSER_INDEX = 'idx_browser_fingerprint';
const NETWORK_INDEX = 'idx_network_fingerprint';

describe('stytch_fingerprints lookup index migration', () => {
  it('declares concurrent btree indexes on browser and network fingerprints', () => {
    const indexes = declaredIndexDefinitions(schema.stytch_fingerprints);
    expect(indexes.get(BROWSER_INDEX)).toEqual({
      columns: ['browser_fingerprint'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
    expect(indexes.get(NETWORK_INDEX)).toEqual({
      columns: ['network_fingerprint'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
  });

  it('keeps existing indexes unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.stytch_fingerprints);
    expect(indexes.get('idx_hardware_fingerprint')).toEqual({
      columns: ['hardware_fingerprint'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('idx_kilo_user_id')).toEqual({
      columns: ['kilo_user_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('idx_stytch_fingerprints_reasons_gin')).toEqual({
      columns: ['reasons'],
      unique: false,
      concurrently: false,
      method: 'gin',
      where: null,
    });
    expect(indexes.get('idx_verdict_action')).toEqual({
      columns: ['verdict_action'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('idx_visitor_fingerprint')).toEqual({
      columns: ['visitor_fingerprint'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
  });

  it('links the snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(611);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<unknown>(previous.idx);
    expect(previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[BROWSER_INDEX]).toBeUndefined();
    expect(previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[NETWORK_INDEX]).toBeUndefined();
    const currentSnapshot = readSnapshot<{
      name: string;
      columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
      isUnique: boolean;
      concurrently: boolean;
      method: string;
      with: Record<string, unknown>;
    }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const expectedIndex = (name: string, column: string) => ({
      name,
      columns: [{ expression: column, isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[BROWSER_INDEX]).toEqual(
      expectedIndex(BROWSER_INDEX, 'browser_fingerprint')
    );
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[NETWORK_INDEX]).toEqual(
      expectedIndex(NETWORK_INDEX, 'network_fingerprint')
    );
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${BROWSER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${BROWSER_INDEX}" ON "${TABLE_NAME}" USING btree ("browser_fingerprint");`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${NETWORK_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${NETWORK_INDEX}" ON "${TABLE_NAME}" USING btree ("network_fingerprint");`,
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

  it('keeps browser and network fingerprint lookups index-eligible', () => {
    const indexes = declaredIndexDefinitions(schema.stytch_fingerprints);
    const tableConfig = getTableConfig(schema.stytch_fingerprints);
    const columns = tableConfig.columns.map(column => column.name);
    expect(columns).toContain('browser_fingerprint');
    expect(columns).toContain('network_fingerprint');

    // Parameterized equality predicates remain eligible because both indexes
    // are full (non-partial) btree indexes.
    for (const [indexName, column] of [
      [BROWSER_INDEX, 'browser_fingerprint'],
      [NETWORK_INDEX, 'network_fingerprint'],
    ] as const) {
      const index = indexes.get(indexName);
      expect(index?.where).toBeNull();
      expect(index?.unique).toBe(false);
      expect(index?.concurrently).toBe(true);
      expect(index?.method).toBe('btree');
      expect(index?.columns).toEqual([column]);
    }
  });
});

describe('stytch_fingerprints visitor/user covering index migration', () => {
  const VISITOR_USER_TAG = '0621_stytch_fingerprints_visitor_user_index';
  const VISITOR_USER_INDEX = 'idx_stytch_fingerprints_visitor_fingerprint_kilo_user_id';
  const VISITOR_USER_PREVIOUS_TAG = '0620_impact_advocate_registration_attempts_claim_index';

  it('declares a concurrent covering btree index on visitor_fingerprint and kilo_user_id', () => {
    const indexes = declaredIndexDefinitions(schema.stytch_fingerprints);
    expect(indexes.get(VISITOR_USER_INDEX)).toEqual({
      columns: ['visitor_fingerprint', 'kilo_user_id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('idx_visitor_fingerprint')).toEqual({
      columns: ['visitor_fingerprint'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
  });

  it('links the snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === VISITOR_USER_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(621);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(VISITOR_USER_PREVIOUS_TAG);
    expect(entry.when).toBeGreaterThan(previous.when);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<unknown>(previous.idx);
    expect(
      previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[VISITOR_USER_INDEX]
    ).toBeUndefined();
    const currentSnapshot = readSnapshot<{
      name: string;
      columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
      isUnique: boolean;
      concurrently: boolean;
      method: string;
      with: Record<string, unknown>;
    }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[VISITOR_USER_INDEX]).toEqual({
      name: VISITOR_USER_INDEX,
      columns: [
        { expression: 'visitor_fingerprint', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readMigrationJournal();
    expect(journal.entries.some(entry => entry.tag === VISITOR_USER_TAG)).toBe(true);
    expect(await getPendingSchemaDiff(journal)).toEqual([]);
  });

  it('uses the retry-safe concurrent index build sequence', () => {
    const sql = readMigrationSql(VISITOR_USER_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${VISITOR_USER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${VISITOR_USER_INDEX}" ON "${TABLE_NAME}" USING btree ("visitor_fingerprint","kilo_user_id");`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
    expect(sql).not.toMatch(/ALTER TABLE\b/);
  });
});
