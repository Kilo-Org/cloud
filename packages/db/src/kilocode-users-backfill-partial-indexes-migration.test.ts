/**
 * Guards the concurrent partial indexes for the daily kilocode_users backfill
 * candidates: normalized_email, email_domain, blocked_at, and
 * blocked_user_pepper. Like `migration-journal.test.ts` this reads generated
 * files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0558_kilocode_users_backfill_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

const NORMALIZED_EMAIL_INDEX = 'IDX_kilocode_users_missing_normalized_email';
const EMAIL_DOMAIN_INDEX = 'IDX_kilocode_users_missing_email_domain';
const BLOCKED_AT_INDEX = 'IDX_kilocode_users_missing_blocked_at';
const BLOCKED_PEPPER_INDEX = 'IDX_kilocode_users_missing_blocked_user_pepper';

const GONE_OR_DELETING_PREDICATE =
  `"kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR ` +
  `"kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %'`;

const NORMALIZED_EMAIL_PREDICATE =
  `"kilocode_users"."normalized_email" IS NULL AND (` +
  `"kilocode_users"."blocked_reason" IS NULL OR NOT (${GONE_OR_DELETING_PREDICATE}))`;
const EMAIL_DOMAIN_PREDICATE =
  `"kilocode_users"."email_domain" IS NULL AND (` +
  `"kilocode_users"."blocked_reason" IS NULL OR NOT (${GONE_OR_DELETING_PREDICATE}))`;
const BLOCKED_AT_PREDICATE =
  `"kilocode_users"."blocked_reason" IS NOT NULL AND ` +
  `"kilocode_users"."blocked_at" IS NULL AND NOT (${GONE_OR_DELETING_PREDICATE})`;
const BLOCKED_PEPPER_PREDICATE =
  `"kilocode_users"."blocked_reason" IS NOT NULL AND ` +
  `"kilocode_users"."api_token_pepper" IS NULL`;

type WhereQuery = { sql: string; params: unknown[] };
type DeclaredIndex = {
  columns: string[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: WhereQuery | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name ?? '',
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readBackfillSource(file: string): string {
  return fs.readFileSync(
    path.join(__dirname, '../../../apps/web/src/lib/backfills', file),
    'utf-8'
  );
}

type UserBackfillRow = {
  id: string;
  normalized_email: string | null;
  email_domain: string | null;
  blocked_reason: string | null;
  blocked_at: string | null;
  api_token_pepper: string | null;
};

function isGoneOrDeleting(reason: string | null): boolean {
  return (
    reason?.startsWith('soft-deleted at ') === true ||
    reason?.startsWith('deletion-in-progress at ') === true
  );
}

function isNormalizedEmailCandidate(row: UserBackfillRow): boolean {
  return row.normalized_email === null && !isGoneOrDeleting(row.blocked_reason);
}

function isEmailDomainCandidate(row: UserBackfillRow): boolean {
  return row.email_domain === null && !isGoneOrDeleting(row.blocked_reason);
}

function isBlockedAtCandidate(row: UserBackfillRow): boolean {
  return (
    row.blocked_reason !== null && row.blocked_at === null && !isGoneOrDeleting(row.blocked_reason)
  );
}

function isBlockedPepperCandidate(row: UserBackfillRow): boolean {
  return row.blocked_reason !== null && row.api_token_pepper === null;
}

function hasMatchingIndex(index: DeclaredIndex | undefined, predicate: string): boolean {
  return (
    index?.concurrently === true &&
    index.unique === false &&
    index.columns.length === 1 &&
    index.columns[0] === 'id' &&
    index.where?.sql === predicate
  );
}

/**
 * Deterministic structural work model. Each backfill query can use its sparse
 * partial index only when the matching concurrent index is declared; otherwise
 * it scans every row in kilocode_users.
 */
function backfillWork(indexes: Map<string, DeclaredIndex>, rows: UserBackfillRow[]) {
  const hasNormalizedEmailIndex = hasMatchingIndex(
    indexes.get(NORMALIZED_EMAIL_INDEX),
    NORMALIZED_EMAIL_PREDICATE
  );
  const hasEmailDomainIndex = hasMatchingIndex(
    indexes.get(EMAIL_DOMAIN_INDEX),
    EMAIL_DOMAIN_PREDICATE
  );
  const hasBlockedAtIndex = hasMatchingIndex(indexes.get(BLOCKED_AT_INDEX), BLOCKED_AT_PREDICATE);
  const hasBlockedPepperIndex = hasMatchingIndex(
    indexes.get(BLOCKED_PEPPER_INDEX),
    BLOCKED_PEPPER_PREDICATE
  );

  return {
    normalizedEmail: hasNormalizedEmailIndex
      ? rows.filter(isNormalizedEmailCandidate).length
      : rows.length,
    emailDomain: hasEmailDomainIndex ? rows.filter(isEmailDomainCandidate).length : rows.length,
    blockedAt: hasBlockedAtIndex ? rows.filter(isBlockedAtCandidate).length : rows.length,
    blockedUserPepper: hasBlockedPepperIndex
      ? rows.filter(isBlockedPepperCandidate).length
      : rows.length,
  };
}

describe('kilocode_users backfill partial indexes', () => {
  it('declares all four partial indexes as concurrent on (id) with matching predicates', () => {
    const indexes = indexDefinitions(schema.kilocode_users);

    expect(indexes.get(NORMALIZED_EMAIL_INDEX)).toEqual({
      columns: ['id'],
      unique: false,
      concurrently: true,
      where: { sql: NORMALIZED_EMAIL_PREDICATE, params: [] },
    });
    expect(indexes.get(EMAIL_DOMAIN_INDEX)).toEqual({
      columns: ['id'],
      unique: false,
      concurrently: true,
      where: { sql: EMAIL_DOMAIN_PREDICATE, params: [] },
    });
    expect(indexes.get(BLOCKED_AT_INDEX)).toEqual({
      columns: ['id'],
      unique: false,
      concurrently: true,
      where: { sql: BLOCKED_AT_PREDICATE, params: [] },
    });
    expect(indexes.get(BLOCKED_PEPPER_INDEX)).toEqual({
      columns: ['id'],
      unique: false,
      concurrently: true,
      where: { sql: BLOCKED_PEPPER_PREDICATE, params: [] },
    });
  });

  it('keeps existing kilocode_users indexes, columns, and check constraints intact', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get('IDX_kilocode_users_normalized_email')).toEqual({
      columns: ['normalized_email'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_kilocode_users_email_domain')).toEqual({
      columns: ['email_domain'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_kilocode_users_blocked_at')).toEqual({
      columns: ['blocked_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_kilocode_users_missing_safety_identifiers')).toMatchObject({
      columns: ['id'],
      unique: false,
      concurrently: true,
    });

    const tableConfig = getTableConfig(schema.kilocode_users);
    const columnNames = tableConfig.columns.map(column => column.name);
    expect(columnNames).toEqual(
      expect.arrayContaining([
        'id',
        'blocked_reason',
        'blocked_at',
        'api_token_pepper',
        'normalized_email',
        'email_domain',
      ])
    );
    const checkNames = tableConfig.checks.map(check => check.name);
    expect(checkNames).toContain('blocked_reason_not_empty');
    expect(checkNames).toContain('kilocode_users_is_super_admin_requires_admin_check');
  });

  it('links the generated snapshot to the previous migration and records all four indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(558);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(
          migrationsDir,
          'meta',
          `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
        ),
        'utf-8'
      )
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);

    const usersIndexes = currentSnapshot.tables['public.kilocode_users']?.indexes ?? {};
    const expected = [
      [NORMALIZED_EMAIL_INDEX, NORMALIZED_EMAIL_PREDICATE],
      [EMAIL_DOMAIN_INDEX, EMAIL_DOMAIN_PREDICATE],
      [BLOCKED_AT_INDEX, BLOCKED_AT_PREDICATE],
      [BLOCKED_PEPPER_INDEX, BLOCKED_PEPPER_PREDICATE],
    ] as const;
    for (const [name, where] of expected) {
      expect(usersIndexes[name]).toEqual({
        name,
        columns: [{ expression: 'id', isExpression: false, asc: true, nulls: 'last' }],
        isUnique: false,
        where,
        concurrently: true,
        method: 'btree',
        with: {},
      });
    }
    expect(usersIndexes['IDX_kilocode_users_normalized_email']).toBeDefined();
    expect(usersIndexes['IDX_kilocode_users_email_domain']).toBeDefined();
    expect(usersIndexes['IDX_kilocode_users_blocked_at']).toBeDefined();
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');

    const snapshotPath = path.join(
      migrationsDir,
      'meta',
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents -- drizzle-kit API types
    const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string } = JSON.parse(
      fs.readFileSync(snapshotPath, 'utf-8')
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema, latestSnapshot.id);
    const pending = await generateMigration(latestSnapshot, currentSchema);

    expect(pending).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql();
    expect(sql.endsWith('\n')).toBe(true);
    expect(sql).toMatch(/^COMMIT;\n--> statement-breakpoint\n/);
    expect(sql).not.toContain(';--> statement-breakpoint');
    expect(sql).not.toContain('--> statement-breakpoint\n--');
    const tokens = sql.split('\n--> statement-breakpoint\n').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${NORMALIZED_EMAIL_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${NORMALIZED_EMAIL_INDEX}" ON "kilocode_users" USING btree ("id") WHERE ${NORMALIZED_EMAIL_PREDICATE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${EMAIL_DOMAIN_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${EMAIL_DOMAIN_INDEX}" ON "kilocode_users" USING btree ("id") WHERE ${EMAIL_DOMAIN_PREDICATE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${BLOCKED_AT_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${BLOCKED_AT_INDEX}" ON "kilocode_users" USING btree ("id") WHERE ${BLOCKED_AT_PREDICATE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${BLOCKED_PEPPER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${BLOCKED_PEPPER_INDEX}" ON "kilocode_users" USING btree ("id") WHERE ${BLOCKED_PEPPER_PREDICATE};`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('matches the daily backfill candidate predicates', () => {
    const emailCandidates = readBackfillSource('email-candidates.ts');
    expect(emailCandidates).toContain('isNull(kilocode_users.normalized_email)');
    expect(emailCandidates).toContain('isNull(kilocode_users.email_domain)');
    expect(emailCandidates).toContain(
      'goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)'
    );

    const blockedAtSource = readBackfillSource('blocked-at.ts');
    expect(blockedAtSource).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(blockedAtSource).toContain('isNull(kilocode_users.blocked_at)');
    expect(blockedAtSource).toContain(
      'goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)'
    );

    const blockedPepperSource = readBackfillSource('blocked-user-pepper.ts');
    expect(blockedPepperSource).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(blockedPepperSource).toContain('isNull(kilocode_users.api_token_pepper)');
  });

  it('scans only predicate-matching rows for each daily backfill', () => {
    const rows: UserBackfillRow[] = [];
    for (let user = 0; user < 20_000; user++) {
      rows.push({
        id: `deleted-${user}`,
        normalized_email: null,
        email_domain: null,
        blocked_reason:
          user % 2 === 0
            ? `soft-deleted at 2026-01-01T00:00:00.000Z`
            : `deletion-in-progress at 2026-01-01T00:00:00.000Z`,
        blocked_at: null,
        api_token_pepper: `pepper-${user}`,
      });
    }
    rows.push(
      {
        id: 'missing-normalized-email',
        normalized_email: null,
        email_domain: 'example.com',
        blocked_reason: null,
        blocked_at: null,
        api_token_pepper: 'pepper-a',
      },
      {
        id: 'missing-email-domain',
        normalized_email: 'user@example.com',
        email_domain: null,
        blocked_reason: null,
        blocked_at: null,
        api_token_pepper: 'pepper-b',
      },
      {
        id: 'missing-blocked-at',
        normalized_email: 'blocked@example.com',
        email_domain: 'example.com',
        blocked_reason: 'spam',
        blocked_at: null,
        api_token_pepper: 'pepper-c',
      },
      {
        id: 'missing-blocked-pepper',
        normalized_email: 'abuse@example.com',
        email_domain: 'example.com',
        blocked_reason: 'abuse',
        blocked_at: '2026-01-01T00:00:00.000Z',
        api_token_pepper: null,
      },
      {
        id: 'complete',
        normalized_email: 'complete@example.com',
        email_domain: 'example.com',
        blocked_reason: null,
        blocked_at: null,
        api_token_pepper: null,
      }
    );

    const indexes = indexDefinitions(schema.kilocode_users);
    const indexed = backfillWork(indexes, rows);
    const unindexed = backfillWork(new Map(), rows);

    expect(indexed).toEqual({
      normalizedEmail: 1,
      emailDomain: 1,
      blockedAt: 1,
      blockedUserPepper: 1,
    });
    expect(unindexed).toEqual({
      normalizedEmail: rows.length,
      emailDomain: rows.length,
      blockedAt: rows.length,
      blockedUserPepper: rows.length,
    });
    expect(indexed.normalizedEmail).toBeLessThan(unindexed.normalizedEmail / 1000);
    expect(indexed.emailDomain).toBeLessThan(unindexed.emailDomain / 1000);
    expect(indexed.blockedAt).toBeLessThan(unindexed.blockedAt / 1000);
    expect(indexed.blockedUserPepper).toBeLessThan(unindexed.blockedUserPepper / 1000);
  });
});
