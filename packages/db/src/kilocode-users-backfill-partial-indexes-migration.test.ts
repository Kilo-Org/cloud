/**
 * Guards the four concurrent partial indexes serving the daily user backfill
 * passes (`normalized_email`, `email_domain`, `blocked_at` and
 * `blocked_user_pepper`). Like `migration-journal.test.ts` this reads generated
 * files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';
import { goneOrDeletingBlockedReasonSql } from './user-soft-delete';
import { GONE_OR_DELETING_BLOCK_REASON_PREFIXES } from './user-soft-delete-reasons';

const MIGRATION_TAG = '0505_kilocode_users_backfill_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PREVIOUS_TAG = '0504_kilocode_users_display_name_edited_at';
const PREVIOUS_IDX = 504;

const GONE_SQL = `(${GONE_OR_DELETING_BLOCK_REASON_PREFIXES.map(
  prefix => `"kilocode_users"."blocked_reason" LIKE '${prefix}%'`
).join(' OR ')})`;
const NOT_GONE_SQL = `"kilocode_users"."blocked_reason" IS NULL OR NOT ${GONE_SQL}`;

const PREDICATE_EXPECTATIONS = {
  IDX_kilocode_users_missing_normalized_email: `"kilocode_users"."normalized_email" IS NULL AND (${NOT_GONE_SQL})`,
  IDX_kilocode_users_missing_email_domain: `"kilocode_users"."email_domain" IS NULL AND (${NOT_GONE_SQL})`,
  IDX_kilocode_users_missing_blocked_at: `"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."blocked_at" IS NULL AND NOT ${GONE_SQL}`,
  IDX_kilocode_users_missing_blocked_user_pepper:
    '"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."api_token_pepper" IS NULL',
} as const;

const INDEX_NAMES = Object.keys(PREDICATE_EXPECTATIONS) as (keyof typeof PREDICATE_EXPECTATIONS)[];

const EXISTING_INDEXES = [
  'IDX_kilocode_users_missing_safety_identifiers',
  'IDX_kilocode_users_normalized_email',
  'IDX_kilocode_users_email_domain',
  'IDX_kilocode_users_blocked_at',
];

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

type BackfillRow = {
  id: string;
  normalized_email: string | null;
  email_domain: string | null;
  blocked_reason: string | null;
  blocked_at: string | null;
  api_token_pepper: string | null;
};

type PredicateName = keyof typeof PREDICATE_EXPECTATIONS;

const GONE_PREFIXES = GONE_OR_DELETING_BLOCK_REASON_PREFIXES;
function isGoneOrDeleting(reason: string | null): boolean {
  return reason !== null && GONE_PREFIXES.some(prefix => reason.startsWith(prefix));
}

function isCandidate(name: PredicateName, row: BackfillRow): boolean {
  switch (name) {
    case 'IDX_kilocode_users_missing_normalized_email':
      return row.normalized_email === null && !isGoneOrDeleting(row.blocked_reason);
    case 'IDX_kilocode_users_missing_email_domain':
      return row.email_domain === null && !isGoneOrDeleting(row.blocked_reason);
    case 'IDX_kilocode_users_missing_blocked_at':
      return (
        row.blocked_reason !== null &&
        row.blocked_at === null &&
        !isGoneOrDeleting(row.blocked_reason)
      );
    case 'IDX_kilocode_users_missing_blocked_user_pepper':
      return row.blocked_reason !== null && row.api_token_pepper === null;
  }
}

/**
 * Counts rows the planner must read to answer the missing count and the
 * backfill batch queries. Without the matching sparse partial index the whole
 * table is sequentially scanned; with it only candidate rows are read and the
 * projected `id` comes from the index.
 */
function planBackfillScan(
  name: PredicateName,
  index: { columns: IndexColumn[]; where: string | null } | undefined,
  rows: BackfillRow[]
) {
  const matchesPredicate =
    index?.where === PREDICATE_EXPECTATIONS[name] &&
    index.columns.length === 1 &&
    index.columns[0]?.name === 'id';
  if (!matchesPredicate) {
    return { rowsRead: rows.length, heapFetches: rows.length, total: rows.length * 2 };
  }
  const candidates = rows.filter(row => isCandidate(name, row));
  return { rowsRead: candidates.length, heapFetches: 0, total: candidates.length };
}

function makeRows(): BackfillRow[] {
  const rows: BackfillRow[] = [];
  for (let user = 0; user < 1000; user++) {
    rows.push({
      id: `user-${user}`,
      normalized_email: `user-${user}@example.com`,
      email_domain: 'example.com',
      blocked_reason: null,
      blocked_at: null,
      api_token_pepper: 'pepper',
    });
  }
  for (let deleted = 0; deleted < 100; deleted++) {
    rows.push({
      id: `deleted-${deleted}`,
      normalized_email: null,
      email_domain: null,
      blocked_reason: `${GONE_PREFIXES[deleted % GONE_PREFIXES.length]}2026-01-01T00:00:00.000Z`,
      blocked_at: null,
      api_token_pepper: 'deleted-pepper',
    });
  }
  for (let missing = 0; missing < 25; missing++) {
    rows.push({
      id: `missing-${missing}`,
      normalized_email: null,
      email_domain: null,
      blocked_reason: 'abuse',
      blocked_at: null,
      api_token_pepper: null,
    });
  }
  return rows;
}

describe('kilocode_users backfill partial indexes', () => {
  it('declares all four concurrent partial indexes on (id) with matching predicates', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    for (const name of INDEX_NAMES) {
      expect(indexes.get(name)).toEqual({
        columns: [{ name: 'id', order: 'asc', nulls: 'last' }],
        unique: false,
        concurrently: true,
        where: PREDICATE_EXPECTATIONS[name],
      });
    }
  });

  it('keeps existing kilocode_users indexes, columns, and check constraints', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    for (const name of EXISTING_INDEXES) {
      expect(indexes.get(name)).toBeDefined();
    }
    expect(indexes.get('IDX_kilocode_users_missing_safety_identifiers')).toMatchObject({
      columns: [{ name: 'id' }],
      concurrently: true,
    });
    expect(indexes.get('IDX_kilocode_users_normalized_email')).toMatchObject({
      columns: [{ name: 'normalized_email' }],
      where: null,
    });
    expect(indexes.get('IDX_kilocode_users_email_domain')).toMatchObject({
      columns: [{ name: 'email_domain' }],
      where: null,
    });
    expect(indexes.get('IDX_kilocode_users_blocked_at')).toMatchObject({
      columns: [{ name: 'blocked_at' }],
      where: null,
    });

    const tableConfig = getTableConfig(schema.kilocode_users);
    const columnNames = tableConfig.columns.map(column => column.name);
    for (const column of [
      'id',
      'normalized_email',
      'email_domain',
      'blocked_reason',
      'blocked_at',
      'api_token_pepper',
    ]) {
      expect(columnNames).toContain(column);
    }
    const checkNames = tableConfig.checks.map(check => check.name);
    expect(checkNames).toContain('kilocode_users_is_super_admin_requires_admin_check');
    expect(checkNames).toContain('blocked_reason_not_empty');
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(PREVIOUS_IDX + 1);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    expect(entry.when).toBeGreaterThan(previous.when);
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
    for (const name of INDEX_NAMES) {
      expect(currentSnapshot.tables['public.kilocode_users']?.indexes[name]).toEqual({
        name,
        columns: [{ expression: 'id', isExpression: false, asc: true, nulls: 'last' }],
        isUnique: false,
        where: PREDICATE_EXPECTATIONS[name],
        concurrently: true,
        method: 'btree',
        with: {},
      });
    }
    for (const name of EXISTING_INDEXES) {
      expect(currentSnapshot.tables['public.kilocode_users']?.indexes[name]).toBeDefined();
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
    for (const name of INDEX_NAMES) {
      expectedTokens.push(`DROP INDEX CONCURRENTLY IF EXISTS "${name}";`);
      expectedTokens.push(
        `CREATE INDEX CONCURRENTLY "${name}" ON "kilocode_users" USING btree ("id") WHERE ${PREDICATE_EXPECTATIONS[name]};`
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
    expect(sql).not.toMatch(/LIKE \$1/);
  });

  it('matches the backfill candidate predicates and emits parameter-free literals', () => {
    const backfillsDir = path.join(__dirname, '../../../apps/web/src/lib/backfills');
    const emails = fs.readFileSync(path.join(backfillsDir, 'email-candidates.ts'), 'utf-8');
    const blockedAt = fs.readFileSync(path.join(backfillsDir, 'blocked-at.ts'), 'utf-8');
    const pepper = fs.readFileSync(path.join(backfillsDir, 'blocked-user-pepper.ts'), 'utf-8');
    expect(emails).toContain('isNull(kilocode_users.normalized_email)');
    expect(emails).toContain('isNull(kilocode_users.email_domain)');
    expect(emails).toContain('goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)');
    expect(blockedAt).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(blockedAt).toContain('isNull(kilocode_users.blocked_at)');
    expect(blockedAt).toContain('goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)');
    expect(pepper).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(pepper).toContain('isNull(kilocode_users.api_token_pepper)');

    const compiled = new PgDialect().sqlToQuery(
      goneOrDeletingBlockedReasonSql(schema.kilocode_users.blocked_reason)
    );
    expect(compiled.params).toEqual([]);
    expect(compiled.sql).toBe(GONE_SQL);
  });

  it('reduces backfill scan work to candidates only', () => {
    const rows = makeRows();
    const indexes = indexDefinitions(schema.kilocode_users);
    for (const name of INDEX_NAMES) {
      const candidateIndex = indexes.get(name);
      const indexed = planBackfillScan(name, candidateIndex, rows);
      const sequential = planBackfillScan(name, undefined, rows);

      expect(indexed).toEqual({ rowsRead: 25, heapFetches: 0, total: 25 });
      expect(sequential).toEqual({ rowsRead: 1125, heapFetches: 1125, total: 2250 });
      expect(indexed.total).toBeLessThan(sequential.total);
    }
  });
});
