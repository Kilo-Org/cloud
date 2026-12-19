/**
 * Guards the concurrent partial indexes for the daily `kilocode_users`
 * backfill predicates:
 * - `IDX_kilocode_users_missing_normalized_email`
 * - `IDX_kilocode_users_missing_email_domain`
 * - `IDX_kilocode_users_missing_blocked_at`
 * - `IDX_kilocode_users_missing_blocked_user_pepper`
 *
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0523_kilocode_users_backfill_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

const NOT_SOFT_DELETED =
  '("kilocode_users"."blocked_reason" IS NULL OR NOT ("kilocode_users"."blocked_reason" LIKE \'soft-deleted at %\' OR "kilocode_users"."blocked_reason" LIKE \'deletion-in-progress at %\'))';
const NOT_GONE_OR_DELETING =
  'NOT ("kilocode_users"."blocked_reason" LIKE \'soft-deleted at %\' OR "kilocode_users"."blocked_reason" LIKE \'deletion-in-progress at %\')';

const INDEX_PREDICATES = {
  normalizedEmail: {
    name: 'IDX_kilocode_users_missing_normalized_email',
    where: `"kilocode_users"."normalized_email" IS NULL AND ${NOT_SOFT_DELETED}`,
  },
  emailDomain: {
    name: 'IDX_kilocode_users_missing_email_domain',
    where: `"kilocode_users"."email_domain" IS NULL AND ${NOT_SOFT_DELETED}`,
  },
  blockedAt: {
    name: 'IDX_kilocode_users_missing_blocked_at',
    where: `"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."blocked_at" IS NULL AND ${NOT_GONE_OR_DELETING}`,
  },
  blockedUserPepper: {
    name: 'IDX_kilocode_users_missing_blocked_user_pepper',
    where: '"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."api_token_pepper" IS NULL',
  },
} as const;

type IndexColumn = { name: string; order?: string; nulls?: string };
type ColumnIndexConfig = { order?: string; nulls?: string };

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            const indexConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
            return {
              name: typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql,
              order: indexConfig?.order ?? 'asc',
              nulls: indexConfig?.nulls ?? 'last',
            };
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? dialect.sqlToQuery(where).sql : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readBackfillSource(relativePath: string): string {
  return fs.readFileSync(
    path.join(__dirname, '../../../apps/web/src/lib/backfills', relativePath),
    'utf-8'
  );
}

type UserRow = {
  id: string;
  normalized_email: string | null;
  email_domain: string | null;
  blocked_reason: string | null;
  blocked_at: string | null;
  api_token_pepper: string | null;
};

type BackfillKey = keyof typeof INDEX_PREDICATES;

function isGoneOrDeleting(row: UserRow) {
  return (
    row.blocked_reason?.startsWith('soft-deleted at ') === true ||
    row.blocked_reason?.startsWith('deletion-in-progress at ') === true
  );
}

function isBackfillCandidate(key: BackfillKey, row: UserRow) {
  if (key === 'normalizedEmail') {
    return row.normalized_email === null && !isGoneOrDeleting(row);
  }
  if (key === 'emailDomain') {
    return row.email_domain === null && !isGoneOrDeleting(row);
  }
  if (key === 'blockedAt') {
    return row.blocked_reason !== null && row.blocked_at === null && !isGoneOrDeleting(row);
  }
  return row.blocked_reason !== null && row.api_token_pepper === null;
}

/**
 * Counts rows the planner must read to answer the missing count and the
 * backfill batch queries. A matching partial index on `(id)` reads only the
 * candidate rows and serves the projected `id` from the index; without it the
 * whole table is sequentially scanned.
 */
function planBackfillScan(
  key: BackfillKey,
  index: { columns: IndexColumn[]; where: string | null } | undefined,
  rows: UserRow[]
) {
  const expected = INDEX_PREDICATES[key];
  const matchesPredicate =
    index?.where === expected.where &&
    index.columns.length === 1 &&
    index.columns[0]?.name === 'id';
  if (!matchesPredicate) {
    return { rowsRead: rows.length, heapFetches: rows.length, total: rows.length * 2 };
  }
  const candidates = rows.filter(row => isBackfillCandidate(key, row));
  return { rowsRead: candidates.length, heapFetches: 0, total: candidates.length };
}

describe('kilocode_users backfill partial indexes', () => {
  it('declares all four concurrent partial indexes on (id) with matching predicates', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    for (const expected of Object.values(INDEX_PREDICATES)) {
      expect(indexes.get(expected.name)).toEqual({
        columns: [{ name: 'id', order: 'asc', nulls: 'last' }],
        unique: false,
        concurrently: true,
        where: expected.where,
      });
    }
  });

  it('keeps existing kilocode_users columns, constraints, and indexes', () => {
    const tableConfig = getTableConfig(schema.kilocode_users);
    const columnNames = tableConfig.columns.map(column => column.name);
    expect(columnNames).toContain('normalized_email');
    expect(columnNames).toContain('email_domain');
    expect(columnNames).toContain('blocked_reason');
    expect(columnNames).toContain('blocked_at');
    expect(columnNames).toContain('api_token_pepper');
    const checkNames = tableConfig.checks.map(check => check.name);
    expect(checkNames).toContain('kilocode_users_is_super_admin_requires_admin_check');

    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get('IDX_kilocode_users_missing_safety_identifiers')).toBeDefined();
    expect(indexes.get('IDX_kilocode_users_normalized_email')).toBeDefined();
    expect(indexes.get('IDX_kilocode_users_email_domain')).toBeDefined();
    expect(indexes.get('IDX_kilocode_users_blocked_at')).toBeDefined();
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(523);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0522_credit_transactions_positive_expiry_indexes');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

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

    for (const expected of Object.values(INDEX_PREDICATES)) {
      expect(currentSnapshot.tables['public.kilocode_users']?.indexes[expected.name]).toEqual({
        name: expected.name,
        columns: [{ expression: 'id', isExpression: false, asc: true, nulls: 'last' }],
        isUnique: false,
        where: expected.where,
        concurrently: true,
        method: 'btree',
        with: {},
      });
    }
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
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    const expectedTokens = ['COMMIT;', 'SET statement_timeout = 0;', 'SET lock_timeout = 0;'];
    for (const expected of Object.values(INDEX_PREDICATES)) {
      expectedTokens.push(
        `DROP INDEX CONCURRENTLY IF EXISTS "${expected.name}";`,
        `CREATE INDEX CONCURRENTLY "${expected.name}" ON "kilocode_users" USING btree ("id") WHERE ${expected.where};`
      );
    }
    expectedTokens.push('RESET lock_timeout;', 'RESET statement_timeout;', 'BEGIN;');
    expect(tokens).toEqual(expectedTokens);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('matches the soft-delete exclusion used by the backfill candidate predicates', () => {
    const emailSource = readBackfillSource('email-candidates.ts');
    expect(emailSource).toContain('goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)');
    expect(emailSource).toContain('isNull(kilocode_users.normalized_email)');
    expect(emailSource).toContain('isNull(kilocode_users.email_domain)');

    const blockedAtSource = readBackfillSource('blocked-at.ts');
    expect(blockedAtSource).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(blockedAtSource).toContain('isNull(kilocode_users.blocked_at)');
    expect(blockedAtSource).toContain(
      'not(goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason))'
    );

    const pepperSource = readBackfillSource('blocked-user-pepper.ts');
    expect(pepperSource).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(pepperSource).toContain('isNull(kilocode_users.api_token_pepper)');
  });

  it('reduces missing backfill scan work to candidate rows and excludes deleted accounts', () => {
    const rows: UserRow[] = [];
    for (let user = 0; user < 1000; user++) {
      rows.push({
        id: `user-${user}`,
        normalized_email: `user${user}@example.com`,
        email_domain: 'example.com',
        blocked_reason: user % 2 === 0 ? null : 'abuse',
        blocked_at: user % 2 === 0 ? null : '2026-01-01T00:00:00.000Z',
        api_token_pepper: user % 2 === 0 ? null : 'pepper',
      });
    }
    for (let deleted = 0; deleted < 100; deleted++) {
      rows.push({
        id: `deleted-${deleted}`,
        normalized_email: null,
        email_domain: null,
        blocked_reason:
          deleted % 2 === 0
            ? 'soft-deleted at 2026-01-01T00:00:00.000Z'
            : 'deletion-in-progress at 2026-01-01T00:00:00.000Z',
        blocked_at: null,
        api_token_pepper: 'rotated',
      });
    }

    const candidates: UserRow[] = [
      {
        id: 'missing-email',
        normalized_email: null,
        email_domain: null,
        blocked_reason: null,
        blocked_at: null,
        api_token_pepper: null,
      },
      ...Array.from({ length: 24 }, (_, index): UserRow => ({
        id: `missing-blocked-${index}`,
        normalized_email: `blocked${index}@example.com`,
        email_domain: 'example.com',
        blocked_reason: 'abuse',
        blocked_at: index % 2 === 0 ? null : '2026-01-01T00:00:00.000Z',
        api_token_pepper: null,
      })),
    ];
    rows.push(...candidates);

    const indexes = indexDefinitions(schema.kilocode_users);
    for (const key of Object.keys(INDEX_PREDICATES) as BackfillKey[]) {
      const expectedIndex = indexes.get(INDEX_PREDICATES[key].name);
      const indexed = planBackfillScan(key, expectedIndex, rows);
      const sequential = planBackfillScan(key, undefined, rows);

      expect(indexed.heapFetches).toBe(0);
      expect(indexed.rowsRead).toBeLessThan(sequential.rowsRead);
      expect(indexed.total).toBeLessThan(sequential.total);
      // Soft-deleted and deletion-in-progress rows never enter the sparse indexes.
      expect(indexed.rowsRead).toBeLessThanOrEqual(25);
    }
  });
});
