/**
 * Guards the concurrent B-tree index on `web_session_signout_attempts`:
 * `IDX_web_session_signout_attempts_created_at` on `(created_at)`.
 * The retention sweep deletes expired receipts oldest-first; without this
 * index it sorts and locks the whole table. Like `migration-journal.test.ts`
 * this reads generated files and schema definitions only, so it runs without
 * a database.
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

const MIGRATION_TAG = '0543_web_session_signout_attempts_created_at_index';
const INDEX_NAME = 'IDX_web_session_signout_attempts_created_at';

describe('web_session_signout_attempts created_at index migration', () => {
  it('declares the concurrent btree index', () => {
    const indexes = declaredIndexDefinitions(schema.web_session_signout_attempts);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
  });

  it('keeps every existing column and the composite primary key unchanged', () => {
    const tableConfig = getTableConfig(schema.web_session_signout_attempts);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'kilo_user_id',
      'attempt_key',
      'created_at',
    ]);
    expect(tableConfig.primaryKeys.map(key => key.columns.map(column => column.name))).toEqual([
      ['kilo_user_id', 'attempt_key'],
    ]);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(543);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0542_cloud_agent_worktrees_session_manifest_gin_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(
      currentSnapshot.tables['public.web_session_signout_attempts']?.indexes[INDEX_NAME]
    ).toEqual({
      name: INDEX_NAME,
      columns: [
        {
          expression: 'created_at',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "web_session_signout_attempts" USING btree ("created_at");`,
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
