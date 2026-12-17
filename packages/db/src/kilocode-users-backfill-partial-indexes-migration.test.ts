/**
 * Guards the four concurrent partial indexes for the daily user backfill
 * candidates: `IDX_kilocode_users_missing_normalized_email`,
 * `IDX_kilocode_users_missing_email_domain`,
 * `IDX_kilocode_users_missing_blocked_at`, and
 * `IDX_kilocode_users_missing_blocked_user_pepper` on `kilocode_users (id)`.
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

const MIGRATION_TAG = '0503_kilocode_users_backfill_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

const GONE_OR_DELETING_PREFIXES = ['soft-deleted at ', 'deletion-in-progress at '];

const INDEX_PREDICATES = {
  IDX_kilocode_users_missing_normalized_email:
    '"kilocode_users"."normalized_email" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR NOT ("kilocode_users"."blocked_reason" LIKE \'soft-deleted at %\' OR "kilocode_users"."blocked_reason" LIKE \'deletion-in-progress at %\'))',
  IDX_kilocode_users_missing_email_domain:
    '"kilocode_users"."email_domain" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR NOT ("kilocode_users"."blocked_reason" LIKE \'soft-deleted at %\' OR "kilocode_users"."blocked_reason" LIKE \'deletion-in-progress at %\'))',
  IDX_kilocode_users_missing_blocked_at:
    '"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."blocked_at" IS NULL AND NOT ("kilocode_users"."blocked_reason" LIKE \'soft-deleted at %\' OR "kilocode_users"."blocked_reason" LIKE \'deletion-in-progress at %\')',
  IDX_kilocode_users_missing_blocked_user_pepper:
    '"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."api_token_pepper" IS NULL',
} as const;

const NEW_INDEX_NAMES = Object.keys(INDEX_PREDICATES) as (keyof typeof INDEX_PREDICATES)[];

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

type BackfillUserRow = {
  id: string;
  normalized_email: string | null;
  email_domain: string | null;
  blocked_reason: string | null;
  blocked_at: string | null;
  api_token_pepper: string | null;
};

function isGoneOrDeleting(blockedReason: string | null) {
  return (
    blockedReason !== null &&
    GONE_OR_DELETING_PREFIXES.some(prefix => blockedReason.startsWith(prefix))
  );
}

type BackfillPredicate = (row: BackfillUserRow) => boolean;

const BACKFILL_PREDICATES: Record<keyof typeof INDEX_PREDICATES, BackfillPredicate> = {
  IDX_kilocode_users_missing_normalized_email: row =>
    row.normalized_email === null && !isGoneOrDeleting(row.blocked_reason),
  IDX_kilocode_users_missing_email_domain: row =>
    row.email_domain === null && !isGoneOrDeleting(row.blocked_reason),
  IDX_kilocode_users_missing_blocked_at: row =>
    row.blocked_reason !== null &&
    row.blocked_at === null &&
    !isGoneOrDeleting(row.blocked_reason),
  IDX_kilocode_users_missing_blocked_user_pepper: row =>
    row.blocked_reason !== null && row.api_token_pepper === null,
};

/**
 * Counts rows the planner must read to answer the missing count and backfill
 * batch queries for one predicate. Without the matching sparse partial index
 * on `(id)` the whole table is sequentially scanned; with it only candidate
 * rows are read and the projected `id` comes from the index.
 */
function planBackfillScan(
  indexName: keyof typeof INDEX_PREDICATES,
  index: { columns: IndexColumn[]; where: string | null } | undefined,
  rows: BackfillUserRow[]
) {
  const matchesPredicate =
    index?.where === INDEX_PREDICATES[indexName] &&
    index.columns.length === 1 &&
    index.columns[0]?.name === 'id';
  if (!matchesPredicate) {
    return { rowsRead: rows.length, heapFetches: rows.length, total: rows.length * 2 };
  }
  const candidates = rows.filter(BACKFILL_PREDICATES[indexName]);
  return { rowsRead: candidates.length, heapFetches: 0, total: candidates.length };
}

function buildBackfillRows(): { rows: BackfillUserRow[]; candidates: Record<string, number> } {
  const rows: BackfillUserRow[] = [];
  for (let user = 0; user < 1000; user++) {
    rows.push({
      id: `backfilled-${user}`,
      normalized_email: `user-${user}@example.com`,
      email_domain: 'example.com',
      blocked_reason: null,
      blocked_at: null,
      api_token_pepper: 'pepper',
    });
  }
  for (let missing = 0; missing < 10; missing++) {
    rows.push({
      id: `missing-normalized-${missing}`,
      normalized_email: null,
      email_domain: 'example.com',
      blocked_reason: missing % 2 === 0 ? null : 'abuse',
      blocked_at: '2026-01-01T00:00:00.000Z',
      api_token_pepper: 'pepper',
    });
  }
  for (let missing = 0; missing < 7; missing++) {
    rows.push({
      id: `missing-domain-${missing}`,
      normalized_email: 'user@example.com',
      email_domain: null,
      blocked_reason: null,
      blocked_at: null,
      api_token_pepper: 'pepper',
    });
  }
  for (let missing = 0; missing < 5; missing++) {
    rows.push({
      id: `missing-blocked-at-${missing}`,
      normalized_email: `blocked-${missing}@example.com`,
      email_domain: 'example.com',
      blocked_reason: 'abuse',
      blocked_at: null,
      api_token_pepper: 'pepper',
    });
  }
  for (let missing = 0; missing < 3; missing++) {
    rows.push({
      id: `missing-pepper-${missing}`,
      normalized_email: `blocked-pepper-${missing}@example.com`,
      email_domain: 'example.com',
      blocked_reason: 'abuse',
      blocked_at: '2026-01-01T00:00:00.000Z',
      api_token_pepper: null,
    });
  }
  // Soft-deleted and deletion-in-progress users clear email fields and have a
  // rotated pepper, so the sparse indexes must exclude them even though those
  // columns are NULL.
  for (let gone = 0; gone < 40; gone++) {
    const prefix = gone % 2 === 0 ? 'soft-deleted at ' : 'deletion-in-progress at ';
    rows.push({
      id: `gone-${gone}`,
      normalized_email: null,
      email_domain: null,
      blocked_reason: `${prefix}2026-01-01T00:00:00.000Z`,
      blocked_at: null,
      api_token_pepper: 'rotated-pepper',
    });
  }

  const candidates: Record<string, number> = {};
  for (const name of NEW_INDEX_NAMES) {
    candidates[name] = rows.filter(BACKFILL_PREDICATES[name]).length;
  }
  return { rows, candidates };
}

describe('kilocode_users backfill partial indexes migration', () => {
  it('declares all four concurrent partial indexes on (id) with matching predicates', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    for (const name of NEW_INDEX_NAMES) {
      expect(indexes.get(name)).toEqual({
        columns: [{ name: 'id', order: 'asc', nulls: 'last' }],
        unique: false,
        concurrently: true,
        where: INDEX_PREDICATES[name],
      });
    }
  });

  it('keeps existing kilocode_users indexes, columns, and check constraints', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get(EXISTING_INDEXES[0] ?? '')).toMatchObject({
      columns: [{ name: 'id' }],
      unique: false,
      concurrently: true,
      where:
        '"kilocode_users"."openrouter_upstream_safety_identifier" IS NULL OR "kilocode_users"."openrouter_downstream_safety_identifier" IS NULL OR "kilocode_users"."vercel_downstream_safety_identifier" IS NULL',
    });
    expect(indexes.get(EXISTING_INDEXES[1] ?? '')).toMatchObject({
      columns: [{ name: 'normalized_email' }],
      unique: false,
    });
    expect(indexes.get(EXISTING_INDEXES[2] ?? '')).toMatchObject({
      columns: [{ name: 'email_domain' }],
      unique: false,
    });
    expect(indexes.get(EXISTING_INDEXES[3] ?? '')).toMatchObject({
      columns: [{ name: 'blocked_at' }],
      unique: false,
    });

    const tableConfig = getTableConfig(schema.kilocode_users);
    const columnNames = tableConfig.columns.map(column => column.name);
    for (const column of [
      'normalized_email',
      'email_domain',
      'blocked_reason',
      'blocked_at',
      'api_token_pepper',
    ]) {
      expect(columnNames).toContain(column);
    }
    const checkNames = tableConfig.checks.map(check => check.name);
    expect(checkNames).toContain('blocked_reason_not_empty');
    expect(checkNames).toContain('kilocode_users_is_super_admin_requires_admin_check');
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(503);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0502_credit_transactions_kilo_pass_org_balance_indexes');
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
    for (const name of NEW_INDEX_NAMES) {
      expect(currentSnapshot.tables['public.kilocode_users']?.indexes[name]).toEqual({
        name,
        columns: [{ expression: 'id', isExpression: false, asc: true, nulls: 'last' }],
        isUnique: false,
        where: INDEX_PREDICATES[name],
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
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      ...NEW_INDEX_NAMES.flatMap(name => [
        `DROP INDEX CONCURRENTLY IF EXISTS "${name}";`,
        `CREATE INDEX CONCURRENTLY "${name}" ON "kilocode_users" USING btree ("id") WHERE ${INDEX_PREDICATES[name]};`,
      ]),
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

  it('reduces each backfill scan to sparse candidates only', () => {
    const { rows, candidates } = buildBackfillRows();
    const indexes = indexDefinitions(schema.kilocode_users);

    for (const name of NEW_INDEX_NAMES) {
      const indexed = planBackfillScan(name, indexes.get(name), rows);
      const sequential = planBackfillScan(name, undefined, rows);
      expect(indexed).toEqual({
        rowsRead: candidates[name],
        heapFetches: 0,
        total: candidates[name],
      });
      expect(sequential).toEqual({
        rowsRead: rows.length,
        heapFetches: rows.length,
        total: rows.length * 2,
      });
      expect(indexed.total).toBeLessThan(sequential.total);
    }
  });
});
