/**
 * Guards the concurrent partial expression B-tree index on `web_browser_continuations`:
 * `idx_web_browser_continuations_retirement_due` on
 * `(("facts"->>'environment'), ("facts"->>'retryAt'), "expires_at")`
 * `WHERE starts_with("web_browser_continuations"."proof_hash", 'uts-session-retirement:')`.
 * The UTS browser retirement reconciliation cron claims due receipts with that exact
 * predicate and orders by `facts->>'retryAt'`; without the index it scans non-retirement
 * continuations and sorts before applying `LIMIT 12 FOR UPDATE SKIP LOCKED`.
 * Like `migration-journal.test.ts` this reads generated files and schema definitions only,
 * so it runs without a database.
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

const MIGRATION_TAG = '0535_web_browser_continuations_retirement_due_index';
const INDEX_NAME = 'idx_web_browser_continuations_retirement_due';
const PREDICATE = `starts_with("web_browser_continuations"."proof_hash", 'uts-session-retirement:')`;

describe('web_browser_continuations retirement_due index migration', () => {
  it('declares the concurrent partial expression btree index', () => {
    const indexes = declaredIndexDefinitions(schema.web_browser_continuations);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [`("facts"->>'environment')`, `("facts"->>'retryAt')`, 'expires_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: PREDICATE, params: [] },
    });
  });

  it('keeps every existing column, primary key, foreign key, and index unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.web_browser_continuations);
    expect(indexes.get('idx_web_browser_continuations_binding')).toEqual({
      columns: ['binding_hash'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('idx_web_browser_continuations_expires_at')).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('idx_web_browser_continuations_user_id')).toEqual({
      columns: ['user_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('idx_web_browser_continuations_captcha_guid')).toEqual({
      columns: ['captcha_guid'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });

    const tableConfig = getTableConfig(schema.web_browser_continuations);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'proof_hash',
      'binding_hash',
      'generation',
      'kind',
      'user_id',
      'captcha_guid',
      'facts',
      'expires_at',
    ]);
    expect(tableConfig.columns.find(column => column.name === 'proof_hash')?.primary).toBe(true);
    expect(tableConfig.foreignKeys).toHaveLength(1);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(535);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0534_cli_session_retirements_erase_null_tree_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.web_browser_continuations']?.indexes[INDEX_NAME]).toEqual(
      {
        name: INDEX_NAME,
        columns: [
          {
            expression: `("facts"->>'environment')`,
            isExpression: true,
            asc: true,
            nulls: 'last',
          },
          {
            expression: `("facts"->>'retryAt')`,
            isExpression: true,
            asc: true,
            nulls: 'last',
          },
          { expression: 'expires_at', isExpression: false, asc: true, nulls: 'last' },
        ],
        isUnique: false,
        where: PREDICATE,
        concurrently: true,
        method: 'btree',
        with: {},
      }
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "web_browser_continuations" USING btree (("facts"->>'environment'),("facts"->>'retryAt'),"expires_at") WHERE ${PREDICATE};`,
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
