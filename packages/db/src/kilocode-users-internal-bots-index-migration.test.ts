/**
 * Guards the concurrent partial index on `kilocode_users (id)` that serves the
 * internal bot listing query (`id LIKE 'bot-internal-%'`). Like
 * `migration-journal.test.ts` this reads generated files and schema definitions
 * only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import {
  detailedIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';
import * as schema from './schema';

function readInternalBotUserIdPrefix(): string {
  const source = fs.readFileSync(
    path.join(__dirname, '../../uts-contracts/src/bot-identities.ts'),
    'utf-8'
  );
  const match = source.match(/export const INTERNAL_BOT_USER_ID_PREFIX = '([^']+)';/);
  if (!match?.[1]) throw new Error('missing INTERNAL_BOT_USER_ID_PREFIX');
  return match[1];
}

const INTERNAL_BOT_USER_ID_PREFIX = readInternalBotUserIdPrefix();
const MIGRATION_TAG = '0595_kilocode_users_internal_bots_index';
const INDEX_NAME = 'IDX_kilocode_users_internal_bots';
const INDEX_WHERE = `"kilocode_users"."id" LIKE '${INTERNAL_BOT_USER_ID_PREFIX}%'`;
const PREVIOUS_TAG = '0594_cli_sessions_user_created_index';
const PREVIOUS_SNAPSHOT_ID = '00000000-0000-4000-8000-000000000594';
const SNAPSHOT_ID = '00000000-0000-4000-8000-000000000595';

function readBotUserServiceSource(): string {
  return fs.readFileSync(
    path.join(__dirname, '../../../apps/web/src/lib/bot-users/bot-user-service.ts'),
    'utf-8'
  );
}

describe('kilocode_users internal bots partial index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = detailedIndexDefinitions(schema.kilocode_users);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_WHERE, params: [] },
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(595);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(entry.idx - 1);
    const currentSnapshot = readSnapshot<Record<string, unknown>>(entry.idx);
    expect(previousSnapshot.id).toBe(PREVIOUS_SNAPSHOT_ID);
    expect(previousSnapshot.tables['public.kilocode_users']?.indexes[INDEX_NAME]).toBeUndefined();
    expect(currentSnapshot.id).toBe(SNAPSHOT_ID);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.kilocode_users']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [{ expression: 'id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where: INDEX_WHERE,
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "kilocode_users" USING btree ("id") WHERE ${INDEX_WHERE};`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS/);
  });

  it('uses the matching literal LIKE predicate built from INTERNAL_BOT_USER_ID_PREFIX', () => {
    const source = readBotUserServiceSource();
    expect(source).toContain("LIKE ${sql.raw(`'${INTERNAL_BOT_USER_ID_PREFIX}%'`)}");
    expect(source).not.toMatch(/\blike\s*\(\s*kilocode_users\.id/);
  });
});
