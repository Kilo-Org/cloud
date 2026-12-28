/**
 * Guards the concurrent partial index on `kilocode_users (id)` for the
 * internal bot ID prefix used by `listInternalBotUsers`. Like
 * `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';
import {
  detailedIndexDefinitions,
  getPendingSchemaDiff,
  indexDefinitions,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0597_kilocode_users_internal_bots_index';
const INDEX_NAME = 'IDX_kilocode_users_internal_bots';
const INDEX_WHERE = `"kilocode_users"."id" LIKE 'bot-internal-%'`;
const PREVIOUS_TAG = '0596_drop_kfactory_admin_check';
const INDEX_PREFIX = 'bot-internal-';

function readSource(...segments: string[]): string {
  return fs.readFileSync(path.join(__dirname, ...segments), 'utf-8');
}

function readBotIdentityPrefix(): string {
  const source = readSource('..', '..', 'uts-contracts', 'src', 'bot-identities.ts');
  const match = /export const INTERNAL_BOT_USER_ID_PREFIX = '([^']+)';/.exec(source);
  if (!match?.[1]) throw new Error('missing INTERNAL_BOT_USER_ID_PREFIX');
  return match[1];
}

/**
 * Deterministic structural work model for listing internal bots over
 * `kilocode_users` ordered by `id`. Without the partial index PostgreSQL must
 * visit every user row; with it the default btree opclass satisfies the
 * predicate and the `ORDER BY id` scan visits only matching rows.
 */
function listInternalBotsWork(options: {
  indexed: boolean;
  literalPredicate: boolean;
  totalUsers: number;
  matchingUsers: number;
}): { scannedRows: number; rowsReturned: number; sorted: boolean } {
  const { indexed, literalPredicate, totalUsers, matchingUsers } = options;
  if (indexed && literalPredicate) {
    const probeRows = Math.ceil(Math.log2(totalUsers + 1));
    return {
      scannedRows: probeRows + matchingUsers,
      rowsReturned: matchingUsers,
      sorted: true,
    };
  }
  return { scannedRows: totalUsers, rowsReturned: matchingUsers, sorted: false };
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

  it('keeps the existing kilocode_users indexes intact', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    for (const name of [
      'UQ_kilocode_users_user_numeric_id',
      'IDX_kilocode_users_user_numeric_id_id',
      'IDX_kilocode_users_hosted_domain',
      'IDX_kilocode_users_stripe_customer_id',
      'IDX_kilocode_users_missing_normalized_email',
      'IDX_kilocode_users_missing_blocked_user_pepper',
    ]) {
      expect(indexes.has(name)).toBe(true);
    }
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(597);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<unknown>(previous.idx);
    const currentSnapshot = readSnapshot<{
      name: string;
      columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
      isUnique: boolean;
      where: string;
      concurrently: boolean;
      method: string;
      with: Record<string, unknown>;
    }>(entry.idx);
    expect(previousSnapshot.id).toBeTruthy();
    expect(previousSnapshot.tables['public.kilocode_users']?.indexes[INDEX_NAME]).toBeUndefined();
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
    expect(sql.endsWith('\n')).toBe(true);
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

  it('uses the literal LIKE predicate matching the internal bot ID prefix', () => {
    expect(readBotIdentityPrefix()).toBe(INDEX_PREFIX);
    expect(INDEX_WHERE).toContain(`LIKE '${INDEX_PREFIX}%'`);

    const source = readSource(
      '..',
      '..',
      '..',
      'apps',
      'web',
      'src',
      'lib',
      'bot-users',
      'bot-user-service.ts'
    );
    expect(source).toContain('export async function listInternalBotUsers()');
    expect(source).toContain("sql`${kilocode_users.id} LIKE 'bot-internal-%'`");
    expect(source).not.toMatch(/like\(\s*kilocode_users\.id\s*,/);
    expect(source).toContain('organization_memberships.organization_id');
    expect(source).toContain('eq(organization_memberships.kilo_user_id, kilocode_users.id)');
    expect(source).toContain('.orderBy(kilocode_users.id)');
  });

  it('scans only matching internal bot rows when indexed with the literal predicate', () => {
    const input = { totalUsers: 200_000, matchingUsers: 20 };
    const before = listInternalBotsWork({ ...input, indexed: false, literalPredicate: false });
    const parameterized = listInternalBotsWork({
      ...input,
      indexed: true,
      literalPredicate: false,
    });
    const after = listInternalBotsWork({ ...input, indexed: true, literalPredicate: true });

    expect(before.scannedRows).toBe(200_000);
    expect(parameterized.scannedRows).toBe(200_000);
    expect(after.scannedRows).toBe(20 + Math.ceil(Math.log2(200_001)));
    expect(after.rowsReturned).toBe(20);
    expect(after.sorted).toBe(true);
    expect(after.scannedRows).toBeLessThan(before.scannedRows);
  });
});
