/**
 * Guards the concurrent unconditional index for unfiltered
 * `web_session_revoked_sessions.kilo_user_id` deletes:
 * `IDX_web_session_revoked_sessions_kilo_user_id` on
 * `web_session_revoked_sessions (kilo_user_id)`.
 * Like `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from './schema';
import {
  detailedIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0495_web_session_revoked_sessions_kilo_user_id_index';
const INDEX_NAME = 'IDX_web_session_revoked_sessions_kilo_user_id';

describe('web session revoked sessions kilo_user_id index', () => {
  it('declares the concurrent unconditional index on kilo_user_id', () => {
    const indexes = detailedIndexDefinitions(schema.web_session_revoked_sessions);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'kilo_user_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the expires_at index and primary key unchanged', () => {
    const indexes = detailedIndexDefinitions(schema.web_session_revoked_sessions);
    expect([...indexes.keys()]).toEqual([
      'IDX_web_session_revoked_sessions_expires_at',
      INDEX_NAME,
    ]);
    expect(indexes.get('IDX_web_session_revoked_sessions_expires_at')).toEqual({
      columns: [{ name: 'expires_at', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });

    const tableConfig = getTableConfig(schema.web_session_revoked_sessions);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'session_id_hash',
      'kilo_user_id',
      'expires_at',
      'created_at',
    ]);
    expect(tableConfig.columns.find(column => column.primary)?.name).toBe('session_id_hash');
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(495);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0494_device_session_realtime_closes_lookup_indexes');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(
      currentSnapshot.tables['public.web_session_revoked_sessions']?.indexes[INDEX_NAME]
    ).toEqual({
      name: INDEX_NAME,
      columns: [{ expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' }],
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "web_session_revoked_sessions" USING btree ("kilo_user_id");`,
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
