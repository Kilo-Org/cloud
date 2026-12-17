/**
 * Guards the concurrent partial indexes for the daily user backfill candidates
 * in `apps/web/src/lib/backfills/`: one sparse index per backfill query on
 * `kilocode_users (id)`, filtered by the exact predicates those queries use.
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
import {
  GONE_OR_DELETING_BLOCK_REASON_PREFIXES,
  goneOrDeletingBlockedReasonSql,
} from './user-soft-delete';

const MIGRATION_TAG = '0502_kilocode_users_backfill_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

const EMAIL_DOMAIN_INDEX = 'IDX_kilocode_users_missing_email_domain';
const BLOCKED_AT_INDEX = 'IDX_kilocode_users_missing_blocked_at';
const BLOCKED_PEPPER_INDEX = 'IDX_kilocode_users_missing_blocked_user_pepper';

const GONE_PREDICATE =
  '("kilocode_users"."blocked_reason" LIKE \'soft-deleted at %\' OR "kilocode_users"."blocked_reason" LIKE \'deletion-in-progress at %\')';

const PREDICATES: Record<string, string> = {
  [EMAIL_DOMAIN_INDEX]: `"kilocode_users"."email_domain" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR NOT ${GONE_PREDICATE})`,
  [BLOCKED_AT_INDEX]: `"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."blocked_at" IS NULL AND NOT ${GONE_PREDICATE}`,
  [BLOCKED_PEPPER_INDEX]:
    '"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."api_token_pepper" IS NULL',
};

const NEW_INDEXES = [EMAIL_DOMAIN_INDEX, BLOCKED_AT_INDEX, BLOCKED_PEPPER_INDEX] as const;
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
          whereParams: where ? dialect.sqlToQuery(where).params : [],
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readBackfillSource(name: string): string {
  return fs.readFileSync(
    path.join(__dirname, '../../../apps/web/src/lib/backfills', `${name}.ts`),
    'utf-8'
  );
}

type BackfillUserRow = {
  id: string;
  email_domain: string | null;
  blocked_reason: string | null;
  blocked_at: string | null;
  api_token_pepper: string | null;
};

function isGoneOrDeletingReason(reason: string | null): boolean {
  return (
    reason !== null &&
    GONE_OR_DELETING_BLOCK_REASON_PREFIXES.some(prefix => reason.startsWith(prefix))
  );
}

function isEmailDomainCandidate(row: BackfillUserRow): boolean {
  return (
    row.email_domain === null &&
    (row.blocked_reason === null || !isGoneOrDeletingReason(row.blocked_reason))
  );
}

function isBlockedAtCandidate(row: BackfillUserRow): boolean {
  return (
    row.blocked_reason !== null &&
    row.blocked_at === null &&
    !isGoneOrDeletingReason(row.blocked_reason)
  );
}

function isBlockedPepperCandidate(row: BackfillUserRow): boolean {
  return row.blocked_reason !== null && row.api_token_pepper === null;
}

/**
 * Counts rows the planner must read for one backfill query. Without a matching
 * partial index on `(id)` the whole table is sequentially scanned and every row
 * is fetched from the heap; with it only candidate rows are read from the index.
 */
function planBackfillScan(
  index: { columns: IndexColumn[]; where: string | null } | undefined,
  expectedPredicate: string,
  rows: BackfillUserRow[],
  isCandidate: (row: BackfillUserRow) => boolean
) {
  const matchesPredicate =
    index?.where === expectedPredicate &&
    index.columns.length === 1 &&
    index.columns[0]?.name === 'id';
  if (!matchesPredicate) {
    return { rowsRead: rows.length, heapFetches: rows.length, total: rows.length * 2 };
  }
  const candidates = rows.filter(isCandidate);
  return { rowsRead: candidates.length, heapFetches: 0, total: candidates.length };
}

describe('kilocode_users backfill partial indexes', () => {
  it('declares all three concurrent partial indexes on (id) with matching predicates', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    for (const name of NEW_INDEXES) {
      expect(indexes.get(name)).toEqual({
        columns: [{ name: 'id', order: 'asc', nulls: 'last' }],
        unique: false,
        concurrently: true,
        where: PREDICATES[name],
        whereParams: [],
      });
    }
  });

  it('keeps existing kilocode_users indexes, columns, and check constraints', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get('IDX_kilocode_users_missing_safety_identifiers')).toMatchObject({
      columns: [{ name: 'id' }],
      unique: false,
      concurrently: true,
    });
    expect(indexes.get('IDX_kilocode_users_normalized_email')).toMatchObject({
      columns: [{ name: 'normalized_email' }],
      unique: false,
      where: null,
    });
    expect(indexes.get('IDX_kilocode_users_email_domain')).toMatchObject({
      columns: [{ name: 'email_domain' }],
      unique: false,
      where: null,
    });
    expect(indexes.get('IDX_kilocode_users_blocked_at')).toMatchObject({
      columns: [{ name: 'blocked_at' }],
      unique: false,
      where: null,
    });

    const tableConfig = getTableConfig(schema.kilocode_users);
    const columnNames = tableConfig.columns.map(column => column.name);
    for (const name of ['id', 'email_domain', 'blocked_reason', 'blocked_at', 'api_token_pepper']) {
      expect(columnNames).toContain(name);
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
    expect(entry.idx).toBe(502);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0501_platform_integrations_github_installation_id_index');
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
    for (const name of NEW_INDEXES) {
      expect(currentSnapshot.tables['public.kilocode_users']?.indexes[name]).toEqual({
        name,
        columns: [{ expression: 'id', isExpression: false, asc: true, nulls: 'last' }],
        isUnique: false,
        where: PREDICATES[name],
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
    for (const name of NEW_INDEXES) {
      expectedTokens.push(`DROP INDEX CONCURRENTLY IF EXISTS "${name}";`);
      expectedTokens.push(
        `CREATE INDEX CONCURRENTLY "${name}" ON "kilocode_users" USING btree ("id") WHERE ${PREDICATES[name]};`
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

  it('emits literal gone-or-deleting LIKE patterns with zero bind parameters', () => {
    const dialect = new PgDialect();
    const query = dialect.sqlToQuery(
      goneOrDeletingBlockedReasonSql(schema.kilocode_users.blocked_reason)
    );
    expect(query.params).toEqual([]);
    expect(query.sql).toBe(GONE_PREDICATE);
    expect(query.sql).not.toMatch(/\$\d/);
    for (const prefix of GONE_OR_DELETING_BLOCK_REASON_PREFIXES) {
      expect(query.sql).toContain(`'${prefix}%'`);
    }
  });

  it('matches the backfill candidate predicates', () => {
    const emailDomainSource = readBackfillSource('email-domain');
    expect(emailDomainSource).toContain('isNull(kilocode_users.email_domain)');
    expect(emailDomainSource).toContain('isNull(kilocode_users.blocked_reason)');
    expect(emailDomainSource).toContain(
      'goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)'
    );

    const blockedAtSource = readBackfillSource('blocked-at');
    expect(blockedAtSource).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(blockedAtSource).toContain('isNull(kilocode_users.blocked_at)');
    expect(blockedAtSource).toContain(
      'goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)'
    );

    const blockedPepperSource = readBackfillSource('blocked-user-pepper');
    expect(blockedPepperSource).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(blockedPepperSource).toContain('isNull(kilocode_users.api_token_pepper)');
  });

  it('reduces backfill scan work to candidates only', () => {
    const rows: BackfillUserRow[] = [];
    for (let user = 0; user < 1000; user++) {
      rows.push({
        id: `active-${user}`,
        email_domain: 'example.com',
        blocked_reason: null,
        blocked_at: null,
        api_token_pepper: `pepper-${user}`,
      });
    }
    for (let user = 0; user < 40; user++) {
      rows.push({
        id: `blocked-${user}`,
        email_domain: 'example.com',
        blocked_reason: 'abuse',
        blocked_at: null,
        api_token_pepper: user < 20 ? null : `pepper-${user}`,
      });
    }
    for (let user = 0; user < 30; user++) {
      rows.push({
        id: `missing-domain-${user}`,
        email_domain: null,
        blocked_reason: null,
        blocked_at: null,
        api_token_pepper: `pepper-${user}`,
      });
    }
    for (let user = 0; user < 100; user++) {
      rows.push({
        id: `soft-deleted-${user}`,
        email_domain: null,
        blocked_reason: `soft-deleted at 2026-08-11T12:00:00.000Z`,
        blocked_at: '2026-08-11T12:00:00.000Z',
        api_token_pepper: `pepper-${user}`,
      });
    }
    for (let user = 0; user < 30; user++) {
      rows.push({
        id: `deleting-${user}`,
        email_domain: null,
        blocked_reason: `deletion-in-progress at 2026-08-11T12:00:00.000Z`,
        blocked_at: null,
        api_token_pepper: `pepper-${user}`,
      });
    }

    const indexes = indexDefinitions(schema.kilocode_users);
    const emailDomain = planBackfillScan(
      indexes.get(EMAIL_DOMAIN_INDEX),
      PREDICATES[EMAIL_DOMAIN_INDEX] ?? '',
      rows,
      isEmailDomainCandidate
    );
    const blockedAt = planBackfillScan(
      indexes.get(BLOCKED_AT_INDEX),
      PREDICATES[BLOCKED_AT_INDEX] ?? '',
      rows,
      isBlockedAtCandidate
    );
    const blockedPepper = planBackfillScan(
      indexes.get(BLOCKED_PEPPER_INDEX),
      PREDICATES[BLOCKED_PEPPER_INDEX] ?? '',
      rows,
      isBlockedPepperCandidate
    );
    const sequential = planBackfillScan(undefined, '', rows, isEmailDomainCandidate);

    expect(emailDomain).toEqual({ rowsRead: 30, heapFetches: 0, total: 30 });
    expect(blockedAt).toEqual({ rowsRead: 40, heapFetches: 0, total: 40 });
    expect(blockedPepper).toEqual({ rowsRead: 20, heapFetches: 0, total: 20 });
    expect(sequential).toEqual({ rowsRead: 1200, heapFetches: 1200, total: 2400 });
    expect(emailDomain.total + blockedAt.total + blockedPepper.total).toBeLessThan(
      sequential.total * NEW_INDEXES.length
    );
  });
});
