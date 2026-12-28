/**
 * Guards the concurrent composite index backing purpose-scoped account queries
 * on `magic_link_tokens`: `idx_magic_link_tokens_email_purpose_expires_at` on
 * `("email", "purpose", "expires_at")`. Like `migration-journal.test.ts` this
 * reads generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0610_magic_link_tokens_email_purpose_expires_at_index';
const PREVIOUS_TAG = '0609_internal_read_proxy_revocations_pending_index';
const PREVIOUS_WHEN = 1798462464954;
const INDEX_NAME = 'idx_magic_link_tokens_email_purpose_expires_at';
const TABLE_NAME = 'magic_link_tokens';
const EMAIL_INDEX = 'idx_magic_link_tokens_email';
const EXPIRES_AT_INDEX = 'idx_magic_link_tokens_expires_at';
const CHALLENGE_INDEX = 'UQ_magic_link_tokens_challenge_id';
const CHALLENGE_WHERE = '"magic_link_tokens"."challenge_id" IS NOT NULL';

type MagicLinkTokenRow = {
  email: string;
  purpose: string;
  expires_at: number;
};

type DeclaredIndexMap = ReturnType<typeof declaredIndexDefinitions>;

/**
 * Deterministic structural work model for an account-scoped purpose-code
 * query (`attemptWindowFilter`): `email = $1 AND purpose = $2 AND expires_at > $3`.
 * Without the composite index PostgreSQL reads every row for the email
 * (unrelated auth purposes and expired codes included) before filtering. The
 * composite index walks only the `(email, purpose)` prefix and its
 * `expires_at` range.
 */
function attemptWindowScanWork(
  indexes: DeclaredIndexMap,
  rows: MagicLinkTokenRow[],
  email: string,
  purpose: string,
  cutoff: number
): { rowsRead: number; matchingRows: MagicLinkTokenRow[] } {
  const matchingRows = rows.filter(
    row => row.email === email && row.purpose === purpose && row.expires_at > cutoff
  );
  const composite = indexes.get(INDEX_NAME);
  const usesComposite =
    composite?.concurrently === true &&
    composite.unique === false &&
    composite.columns.join(',') === 'email,purpose,expires_at';
  if (usesComposite) {
    return { rowsRead: matchingRows.length, matchingRows };
  }
  return {
    rowsRead: rows.filter(row => row.email === email).length,
    matchingRows,
  };
}

function buildRows(): MagicLinkTokenRow[] {
  const rows: MagicLinkTokenRow[] = [];
  const email = 'account@example.com';
  const cutoff = 1000;
  // Buried target rows for the requested account and purpose.
  for (let index = 0; index < 2; index++) {
    rows.push({
      email,
      purpose: 'sign_in_code',
      expires_at: cutoff + index + 1,
    });
  }
  // Unrelated purposes for the same account, including live and expired rows.
  for (let index = 0; index < 200; index++) {
    rows.push({
      email,
      purpose: index % 2 === 0 ? 'magic_link' : 'passkey_enrollment',
      expires_at: cutoff + index + 1,
    });
  }
  // Expired rows for the requested account and purpose.
  for (let index = 0; index < 200; index++) {
    rows.push({
      email,
      purpose: 'sign_in_code',
      expires_at: cutoff - index,
    });
  }
  // Rows for other accounts.
  for (let index = 0; index < 500; index++) {
    rows.push({
      email: `other-${index}@example.com`,
      purpose: 'sign_in_code',
      expires_at: cutoff + 100,
    });
  }
  return rows;
}

describe('magic_link_tokens email purpose expires_at index migration', () => {
  it('declares the account purpose-code composite index as concurrent', () => {
    const indexes = declaredIndexDefinitions(schema.magic_link_tokens);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['email', 'purpose', 'expires_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
    expect(Buffer.byteLength(INDEX_NAME, 'utf8')).toBeLessThanOrEqual(63);
  });

  it('preserves the existing indexes and check constraints unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.magic_link_tokens);

    expect(indexes.get(EMAIL_INDEX)).toEqual({
      columns: ['email'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get(EXPIRES_AT_INDEX)).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get(CHALLENGE_INDEX)).toEqual({
      columns: ['challenge_id'],
      unique: true,
      concurrently: true,
      method: 'btree',
      where: { sql: CHALLENGE_WHERE, params: [] },
    });

    const checks = getTableConfig(schema.magic_link_tokens).checks.map(check => check.name);
    expect(checks).toEqual(['check_expires_at_future', 'check_magic_link_tokens_purpose']);
  });

  it('chains the journal and snapshot and has no pending schema diff', async () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(610);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);

    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    expect(previous).toMatchObject({ idx: 609, tag: PREVIOUS_TAG });
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = readSnapshot<{ id: string }>(previous.idx);
    expect(previousSnapshot.id).toBe('00000000-0000-4000-8000-000000000609');
    const snapshot = readSnapshot<{
      name: string;
      columns: { expression: string }[];
      isUnique: boolean;
      concurrently: boolean;
      where?: string;
    }>(entry.idx);
    expect(snapshot.id).toBe('00000000-0000-4000-8000-000000000610');
    expect(snapshot.prevId).toBe(previousSnapshot.id);

    const tableIndexes = snapshot.tables[`public.${TABLE_NAME}`]?.indexes;
    expect(tableIndexes?.[INDEX_NAME]).toMatchObject({
      name: INDEX_NAME,
      columns: [{ expression: 'email' }, { expression: 'purpose' }, { expression: 'expires_at' }],
      isUnique: false,
      concurrently: true,
    });
    expect(tableIndexes?.[INDEX_NAME]?.where).toBeUndefined();
    expect(tableIndexes?.[EMAIL_INDEX]).toBeDefined();
    expect(tableIndexes?.[EXPIRES_AT_INDEX]).toBeDefined();
    expect(tableIndexes?.[CHALLENGE_INDEX]).toBeDefined();

    await expect(getPendingSchemaDiff()).resolves.toEqual([]);
  });

  it('builds the concurrent index retry-safely with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("email","purpose","expires_at");`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);
    expect(sql.endsWith('\n')).toBe(true);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('aligns with the purpose-scoped queries in purpose-email-code.ts', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const source = fs.readFileSync(
      path.join(root, 'apps/web/src/lib/auth/purpose-email-code.ts'),
      'utf-8'
    );
    expect(source).toContain('eq(magic_link_tokens.email, email)');
    expect(source).toContain('eq(magic_link_tokens.purpose, config.purpose)');
    expect(source).toContain('magic_link_tokens.expires_at} > ${at} - ${attemptWindow}');
    expect(source).toContain('MAX(${magic_link_tokens.expires_at})');
    expect(source).toContain('WHERE expires_at < ${cutoff}::timestamptz');
    expect(source).toContain('ORDER BY expires_at ASC');
  });

  it('reduces structural attempt-window scan work without changing results', () => {
    const indexes = declaredIndexDefinitions(schema.magic_link_tokens);
    const rows = buildRows();
    const email = 'account@example.com';
    const purpose = 'sign_in_code';
    const cutoff = 1000;

    const indexed = attemptWindowScanWork(indexes, rows, email, purpose, cutoff);
    const legacy = attemptWindowScanWork(new Map(), rows, email, purpose, cutoff);

    expect(indexed.matchingRows).toEqual(legacy.matchingRows);
    expect(indexed.matchingRows).toHaveLength(2);
    expect(indexed.rowsRead).toBe(2);
    expect(legacy.rowsRead).toBe(402);
    expect(indexed.rowsRead).toBeLessThan(legacy.rowsRead / 100);
  });
});
