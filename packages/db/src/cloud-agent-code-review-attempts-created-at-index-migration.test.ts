/**
 * Guards the concurrent B-tree index on
 * `cloud_agent_code_review_attempts ("created_at")`. Attempt-based admin
 * code review analytics filter and order by `created_at`, mirroring
 * `idx_cloud_agent_code_reviews_created_at`. Like `migration-journal.test.ts`
 * this reads generated files and schema definitions only, so it runs without a
 * database.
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

const MIGRATION_TAG = '0612_cloud_agent_code_review_attempts_created_at_index';
const TABLE_NAME = 'cloud_agent_code_review_attempts';
const PREVIOUS_TAG = '0611_stytch_fingerprints_lookup_indexes';
const PREVIOUS_WHEN = 1798464464954;
const CREATED_AT_INDEX = 'idx_cloud_agent_code_review_attempts_created_at';

describe('cloud_agent_code_review_attempts created_at index migration', () => {
  it('declares a concurrent btree index on created_at', () => {
    const indexes = declaredIndexDefinitions(schema.cloud_agent_code_review_attempts);
    expect(indexes.get(CREATED_AT_INDEX)).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
  });

  it('keeps existing indexes unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.cloud_agent_code_review_attempts);
    expect(indexes.get('UQ_cloud_agent_code_review_attempts_review_attempt_number')).toEqual({
      columns: ['code_review_id', 'attempt_number'],
      unique: true,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    for (const name of [
      'idx_cloud_agent_code_review_attempts_code_review_id',
      'idx_cloud_agent_code_review_attempts_session_id',
      'idx_cloud_agent_code_review_attempts_cli_session_id',
      'idx_cloud_agent_code_review_attempts_status',
      'idx_cloud_agent_code_review_attempts_retry_reason',
    ]) {
      const index = indexes.get(name);
      expect(index).toBeDefined();
      expect(index?.unique).toBe(false);
      expect(index?.where).toBeNull();
      expect(index?.method).toBe('btree');
    }
    expect(indexes.get('idx_cloud_agent_code_review_attempts_retry_of_attempt_id')).toEqual({
      columns: ['retry_of_attempt_id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
  });

  it('links the snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(612);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<unknown>(previous.idx);
    expect(
      previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[CREATED_AT_INDEX]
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
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[CREATED_AT_INDEX]).toEqual({
      name: CREATED_AT_INDEX,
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
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${CREATED_AT_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${CREATED_AT_INDEX}" ON "${TABLE_NAME}" USING btree ("created_at");`,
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

  it('keeps created_at date-window filters index-eligible', () => {
    const indexes = declaredIndexDefinitions(schema.cloud_agent_code_review_attempts);
    const tableConfig = getTableConfig(schema.cloud_agent_code_review_attempts);
    const columns = tableConfig.columns.map(column => column.name);
    expect(columns).toContain('created_at');

    // Full (non-partial) btree index keeps parameterized `>= start AND < end`
    // filters and `ORDER BY created_at DESC LIMIT N` index-eligible.
    const index = indexes.get(CREATED_AT_INDEX);
    expect(index?.where).toBeNull();
    expect(index?.unique).toBe(false);
    expect(index?.concurrently).toBe(true);
    expect(index?.method).toBe('btree');
    expect(index?.columns).toEqual(['created_at']);
  });
});
