/**
 * Guards the concurrent partial index for normalized-email domain
 * canonicalization candidates: `IDX_kilocode_users_noncanonical_normalized_email`
 * on `kilocode_users (id)`. The counts and backfill queries both filter by
 * `nonCanonicalNormalizedEmailCandidates`, so the index predicate must match
 * that predicate instead of scanning the whole table on every counts request.
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';
import * as schema from './schema';
import { nonCanonicalNormalizedEmailCandidates } from '../../../apps/web/src/lib/backfills/email-candidates';

const MIGRATION_TAG = '0600_kilocode_users_noncanonical_normalized_email_index';
const PREVIOUS_TAG = '0599_organization_memberships_org_role_user_index';
const INDEX_NAME = 'IDX_kilocode_users_noncanonical_normalized_email';

const GONE_OR_DELETING_PREDICATE =
  `"kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR ` +
  `"kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %'`;
const DOMAIN_SUBSTRING = `substring("kilocode_users"."normalized_email" from '@([^@]*)$')`;
const INDEX_PREDICATE =
  `"kilocode_users"."normalized_email" IS NOT NULL AND ` +
  `octet_length(${DOMAIN_SUBSTRING}) > length(${DOMAIN_SUBSTRING}) AND ` +
  `${DOMAIN_SUBSTRING} !~ '[[:space:][:cntrl:]/?#:@%]' AND ` +
  `strpos(${DOMAIN_SUBSTRING}, chr(92)) = 0 AND (` +
  `"kilocode_users"."blocked_reason" IS NULL OR NOT (${GONE_OR_DELETING_PREDICATE}))`;

describe('kilocode_users noncanonical normalized email partial index', () => {
  it('declares the concurrent partial index on (id) with the candidate predicate', () => {
    const indexes = declaredIndexDefinitions(schema.kilocode_users);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the candidate query aligned with the indexed predicate', () => {
    expect(nonCanonicalNormalizedEmailCandidates).toBeDefined();
    const { sql } = new PgDialect().sqlToQuery(nonCanonicalNormalizedEmailCandidates!);
    const normalized = sql.toLowerCase();
    expect(normalized).toContain(`"kilocode_users"."normalized_email" is not null`);
    expect(normalized).toContain(
      `octet_length(${DOMAIN_SUBSTRING.toLowerCase()}) > length(${DOMAIN_SUBSTRING.toLowerCase()})`
    );
    expect(sql).toContain(`${DOMAIN_SUBSTRING} !~ '[[:space:][:cntrl:]/?#:@%]'`);
    expect(sql).toContain(`strpos(${DOMAIN_SUBSTRING}, chr(92)) = 0`);
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(600);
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
      where: INDEX_PREDICATE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('builds the concurrent index retry-safely', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    expect(sql.endsWith('\n')).toBe(true);
    expect(sql).not.toContain(';--> statement-breakpoint');
    expect(sql).not.toContain('--> statement-breakpoint\n--');
    const statements = sql.split('\n--> statement-breakpoint\n').map(token => token.trim());
    expect(statements).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "kilocode_users" USING btree ("id") WHERE ${INDEX_PREDICATE};`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    expect(await getPendingSchemaDiff()).toEqual([]);
  });
});
