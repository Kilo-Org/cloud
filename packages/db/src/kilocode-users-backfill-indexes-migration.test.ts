/**
 * Guards the concurrent partial indexes for the daily user backfill candidates:
 * `normalized_email`, `email_domain`, `blocked_at`, and `blocked_user_pepper` on
 * `kilocode_users (id)`. These match the predicates in
 * `apps/web/src/lib/backfills/{email-candidates,blocked-at,blocked-user-pepper}.ts`
 * and the retry-safe concurrent migration format.
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { and, isNotNull, isNull, not, or, type SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';
import {
  GONE_OR_DELETING_BLOCK_REASON_PREFIXES,
  goneOrDeletingBlockedReasonSql,
} from './user-soft-delete';

const MIGRATION_TAG = '0506_kilocode_users_backfill_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PREVIOUS_MIGRATION_TAG = '0505_outbox_retention_indexes';

const BACKFILL_PREDICATES = {
  IDX_kilocode_users_missing_normalized_email: `"kilocode_users"."normalized_email" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR NOT ("kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR "kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %'))`,
  IDX_kilocode_users_missing_email_domain: `"kilocode_users"."email_domain" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR NOT ("kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR "kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %'))`,
  IDX_kilocode_users_missing_blocked_at: `"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."blocked_at" IS NULL AND NOT ("kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR "kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %')`,
  IDX_kilocode_users_missing_blocked_user_pepper:
    '"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."api_token_pepper" IS NULL',
} as const;

const UNCHANGED_KILOCODE_USER_INDEXES = [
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

function isGoneOrDeleting(reason: string | null): boolean {
  return GONE_OR_DELETING_BLOCK_REASON_PREFIXES.some(prefix => reason?.startsWith(prefix) ?? false);
}

const CANDIDATE_MATCHERS: Record<
  keyof typeof BACKFILL_PREDICATES,
  (row: BackfillUserRow) => boolean
> = {
  IDX_kilocode_users_missing_normalized_email: row =>
    row.normalized_email === null && !isGoneOrDeleting(row.blocked_reason),
  IDX_kilocode_users_missing_email_domain: row =>
    row.email_domain === null && !isGoneOrDeleting(row.blocked_reason),
  IDX_kilocode_users_missing_blocked_at: row =>
    row.blocked_reason !== null && row.blocked_at === null && !isGoneOrDeleting(row.blocked_reason),
  IDX_kilocode_users_missing_blocked_user_pepper: row =>
    row.blocked_reason !== null && row.api_token_pepper === null,
};

/**
 * Counts rows the planner must read to answer both the missing count and the
 * backfill batch queries. Without a matching partial index on (id) the whole
 * table is sequentially scanned and every row needs a heap fetch; with the
 * covering partial index only candidate rows are read and the projected `id`
 * comes from the index.
 */
function planBackfillScan(
  indexName: keyof typeof BACKFILL_PREDICATES,
  index: { columns: IndexColumn[]; where: string | null } | undefined,
  rows: BackfillUserRow[]
) {
  const matchesPredicate =
    index?.where === BACKFILL_PREDICATES[indexName] &&
    index.columns.length === 1 &&
    index.columns[0]?.name === 'id';
  if (!matchesPredicate) {
    return { rowsRead: rows.length, heapFetches: rows.length, total: rows.length * 2 };
  }
  const candidates = rows.filter(CANDIDATE_MATCHERS[indexName]);
  return { rowsRead: candidates.length, heapFetches: 0, total: candidates.length };
}

function buildBackfillFixture(): BackfillUserRow[] {
  const rows: BackfillUserRow[] = [];
  for (let user = 0; user < 600; user++) {
    rows.push({
      id: `deleted-${user}`,
      normalized_email: null,
      email_domain: null,
      blocked_reason: `soft-deleted at 2026-08-11T12:00:00.000Z`,
      blocked_at: null,
      api_token_pepper: `deleted-pepper-${user}`,
    });
  }
  for (let user = 0; user < 200; user++) {
    rows.push({
      id: `complete-${user}`,
      normalized_email: `complete-${user}@example.com`,
      email_domain: 'example.com',
      blocked_reason: null,
      blocked_at: '2026-01-01T00:00:00.000Z',
      api_token_pepper: `complete-pepper-${user}`,
    });
  }
  for (let user = 0; user < 50; user++) {
    rows.push({
      id: `missing-normalized-email-${user}`,
      normalized_email: null,
      email_domain: 'example.com',
      blocked_reason: null,
      blocked_at: '2026-01-01T00:00:00.000Z',
      api_token_pepper: `pepper-${user}`,
    });
    rows.push({
      id: `missing-email-domain-${user}`,
      normalized_email: `domain-${user}@example.com`,
      email_domain: null,
      blocked_reason: null,
      blocked_at: '2026-01-01T00:00:00.000Z',
      api_token_pepper: `pepper-${user}`,
    });
    rows.push({
      id: `missing-blocked-at-${user}`,
      normalized_email: `blocked-${user}@example.com`,
      email_domain: 'example.com',
      blocked_reason: 'abuse',
      blocked_at: null,
      api_token_pepper: `pepper-${user}`,
    });
    rows.push({
      id: `missing-blocked-pepper-${user}`,
      normalized_email: `pepper-${user}@example.com`,
      email_domain: 'example.com',
      blocked_reason: 'abuse',
      blocked_at: '2026-01-01T00:00:00.000Z',
      api_token_pepper: null,
    });
  }
  return rows;
}

describe('kilocode_users backfill partial indexes', () => {
  it('declares four concurrent partial indexes on (id) with matching predicates', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    for (const [name, where] of Object.entries(BACKFILL_PREDICATES)) {
      expect(indexes.get(name)).toEqual({
        columns: [{ name: 'id', order: 'asc', nulls: 'last' }],
        unique: false,
        concurrently: true,
        where,
      });
    }
  });

  it('keeps existing kilocode_users indexes, columns, and check constraints', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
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
    for (const name of UNCHANGED_KILOCODE_USER_INDEXES) {
      expect(indexes.get(name)).toBeDefined();
    }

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
    expect(entry.idx).toBe(506);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_MIGRATION_TAG);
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
      tables: Record<
        string,
        {
          indexes: Record<string, unknown>;
        }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    for (const [name, where] of Object.entries(BACKFILL_PREDICATES)) {
      expect(currentSnapshot.tables['public.kilocode_users']?.indexes[name]).toEqual({
        name,
        columns: [{ expression: 'id', isExpression: false, asc: true, nulls: 'last' }],
        isUnique: false,
        where,
        concurrently: true,
        method: 'btree',
        with: {},
      });
    }
    for (const name of UNCHANGED_KILOCODE_USER_INDEXES) {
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
      ...Object.entries(BACKFILL_PREDICATES).flatMap(([name, where]) => [
        `DROP INDEX CONCURRENTLY IF EXISTS "${name}";`,
        `CREATE INDEX CONCURRENTLY "${name}" ON "kilocode_users" USING btree ("id") WHERE ${where};`,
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

  it('emits predicates as literal SQL matching the partial index WHERE clauses', () => {
    const dialect = new PgDialect();
    const notGoneOrDeleting = or(
      isNull(schema.kilocode_users.blocked_reason),
      not(goneOrDeletingBlockedReasonSql(schema.kilocode_users.blocked_reason))
    );
    const queries = [
      and(isNull(schema.kilocode_users.normalized_email), notGoneOrDeleting),
      and(isNull(schema.kilocode_users.email_domain), notGoneOrDeleting),
      and(
        isNotNull(schema.kilocode_users.blocked_reason),
        isNull(schema.kilocode_users.blocked_at),
        not(goneOrDeletingBlockedReasonSql(schema.kilocode_users.blocked_reason))
      ),
      and(
        isNotNull(schema.kilocode_users.blocked_reason),
        isNull(schema.kilocode_users.api_token_pepper)
      ),
    ];

    const [normalizedEmailQuery, emailDomainQuery, blockedAtQuery, blockedUserPepperQuery] =
      queries;
    for (const query of queries) {
      const compiled = dialect.sqlToQuery(query as SQL);
      expect(compiled.params).toEqual([]);
      expect(compiled.sql).not.toContain('$1');
    }
    for (const query of [normalizedEmailQuery, emailDomainQuery, blockedAtQuery]) {
      const compiled = dialect.sqlToQuery(query as SQL);
      for (const prefix of GONE_OR_DELETING_BLOCK_REASON_PREFIXES) {
        expect(compiled.sql).toContain(`"kilocode_users"."blocked_reason" LIKE '${prefix}%'`);
      }
    }
    const blockedUserPepperSql = dialect
      .sqlToQuery(blockedUserPepperQuery as SQL)
      .sql.toLowerCase();
    expect(blockedUserPepperSql).toContain(
      '"kilocode_users"."blocked_reason" is not null and "kilocode_users"."api_token_pepper" is null'
    );
  });

  it('reduces each backfill scan to candidate rows only', () => {
    const rows = buildBackfillFixture();
    const indexes = indexDefinitions(schema.kilocode_users);

    const indexNames = Object.keys(BACKFILL_PREDICATES) as (keyof typeof BACKFILL_PREDICATES)[];
    for (const indexName of indexNames) {
      const indexed = planBackfillScan(indexName, indexes.get(indexName), rows);
      const sequential = planBackfillScan(indexName, undefined, rows);

      expect(indexed.rowsRead).toBe(50);
      expect(indexed.heapFetches).toBe(0);
      expect(indexed.total).toBe(50);
      expect(sequential.total).toBe(rows.length * 2);
      expect(indexed.total).toBeLessThan(sequential.total);
    }
  });
});
