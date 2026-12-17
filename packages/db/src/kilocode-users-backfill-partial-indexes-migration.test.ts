/**
 * Guards the concurrent partial indexes for the daily user backfill candidate
 * predicates on `kilocode_users (id)`:
 *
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

const MIGRATION_TAG = '0501_kilocode_users_backfill_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const EMAIL_DOMAIN_INDEX = 'IDX_kilocode_users_missing_email_domain';
const BLOCKED_AT_INDEX = 'IDX_kilocode_users_missing_blocked_at';
const BLOCKED_PEPPER_INDEX = 'IDX_kilocode_users_missing_blocked_user_pepper';
const NEW_INDEXES = [EMAIL_DOMAIN_INDEX, BLOCKED_AT_INDEX, BLOCKED_PEPPER_INDEX] as const;
const EXISTING_INDEXES = [
  'IDX_kilocode_users_missing_safety_identifiers',
  'IDX_kilocode_users_email_domain',
  'IDX_kilocode_users_normalized_email',
  'IDX_kilocode_users_blocked_at',
];

const EMAIL_DOMAIN_PREDICATE =
  '"kilocode_users"."email_domain" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR NOT ("kilocode_users"."blocked_reason" LIKE \'soft-deleted at %\' OR "kilocode_users"."blocked_reason" LIKE \'deletion-in-progress at %\'))';
const BLOCKED_AT_PREDICATE =
  '"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."blocked_at" IS NULL AND NOT ("kilocode_users"."blocked_reason" LIKE \'soft-deleted at %\' OR "kilocode_users"."blocked_reason" LIKE \'deletion-in-progress at %\')';
const BLOCKED_PEPPER_PREDICATE =
  '"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."api_token_pepper" IS NULL';

const EXPECTED_PREDICATES: Record<(typeof NEW_INDEXES)[number], string> = {
  [EMAIL_DOMAIN_INDEX]: EMAIL_DOMAIN_PREDICATE,
  [BLOCKED_AT_INDEX]: BLOCKED_AT_PREDICATE,
  [BLOCKED_PEPPER_INDEX]: BLOCKED_PEPPER_PREDICATE,
};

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

function readBackfillSource(file: string): string {
  return fs.readFileSync(
    path.join(__dirname, '../../../apps/web/src/lib/backfills', file),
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

const GONE_OR_DELETING_PREFIXES = ['soft-deleted at ', 'deletion-in-progress at '];

function isGoneOrDeleting(blockedReason: string | null): boolean {
  return GONE_OR_DELETING_PREFIXES.some(prefix => blockedReason?.startsWith(prefix) ?? false);
}

function isEmailDomainCandidate(row: BackfillUserRow): boolean {
  return (
    row.email_domain === null &&
    (row.blocked_reason === null || !isGoneOrDeleting(row.blocked_reason))
  );
}

function isBlockedAtCandidate(row: BackfillUserRow): boolean {
  return (
    row.blocked_reason !== null &&
    row.blocked_at === null &&
    !isGoneOrDeleting(row.blocked_reason)
  );
}

function isBlockedPepperCandidate(row: BackfillUserRow): boolean {
  return row.blocked_reason !== null && row.api_token_pepper === null;
}

type ScanIndex = { columns: IndexColumn[]; where: string | null } | undefined;
type ScanIndexLookup = {
  get(name: string): { columns: IndexColumn[]; where: string | null } | undefined;
};

function matchesIndex(index: ScanIndex, predicate: string): boolean {
  return (
    index?.where === predicate && index.columns.length === 1 && index.columns[0]?.name === 'id'
  );
}

/**
 * Counts rows the planner must read to answer each backfill candidate query.
 * Without a matching partial index on `(id)` the whole table is sequentially
 * scanned; with it only candidate rows are read from the index.
 */
function planBackfillScan(indexes: ScanIndexLookup, rows: BackfillUserRow[]) {
  const plans = [
    {
      index: indexes.get(EMAIL_DOMAIN_INDEX),
      predicate: EMAIL_DOMAIN_PREDICATE,
      candidates: rows.filter(isEmailDomainCandidate),
    },
    {
      index: indexes.get(BLOCKED_AT_INDEX),
      predicate: BLOCKED_AT_PREDICATE,
      candidates: rows.filter(isBlockedAtCandidate),
    },
    {
      index: indexes.get(BLOCKED_PEPPER_INDEX),
      predicate: BLOCKED_PEPPER_PREDICATE,
      candidates: rows.filter(isBlockedPepperCandidate),
    },
  ];

  let rowsRead = 0;
  let heapFetches = 0;
  for (const plan of plans) {
    if (matchesIndex(plan.index, plan.predicate)) {
      rowsRead += plan.candidates.length;
    } else {
      rowsRead += rows.length;
      heapFetches += rows.length;
    }
  }
  return { rowsRead, heapFetches, total: rowsRead + heapFetches };
}

describe('kilocode_users backfill partial indexes', () => {
  it('declares the three concurrent partial indexes on (id) with matching predicates', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    for (const name of NEW_INDEXES) {
      expect(indexes.get(name)).toEqual({
        columns: [{ name: 'id', order: 'asc', nulls: 'last' }],
        unique: false,
        concurrently: true,
        where: EXPECTED_PREDICATES[name],
      });
    }
  });

  it('keeps existing kilocode_users indexes, columns, and check constraints', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    for (const name of EXISTING_INDEXES) {
      expect(indexes.get(name)).toBeDefined();
    }
    expect(indexes.get('IDX_kilocode_users_email_domain')).toMatchObject({
      columns: [{ name: 'email_domain' }],
      unique: false,
    });
    expect(indexes.get('IDX_kilocode_users_blocked_at')).toMatchObject({
      columns: [{ name: 'blocked_at' }],
      unique: false,
    });
    expect(indexes.get('IDX_kilocode_users_missing_safety_identifiers')).toMatchObject({
      columns: [{ name: 'id' }],
      concurrently: true,
    });

    const tableConfig = getTableConfig(schema.kilocode_users);
    const columnNames = tableConfig.columns.map(column => column.name);
    for (const column of ['email_domain', 'blocked_reason', 'blocked_at', 'api_token_pepper']) {
      expect(columnNames).toContain(column);
    }
    const checkNames = tableConfig.checks.map(check => check.name);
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
    expect(entry.idx).toBe(501);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0500_cloud_agent_pr_watch_activity_delivery_index');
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
    const snapshotIndexes = currentSnapshot.tables['public.kilocode_users']?.indexes;
    for (const name of NEW_INDEXES) {
      expect(snapshotIndexes?.[name]).toEqual({
        name,
        columns: [{ expression: 'id', isExpression: false, asc: true, nulls: 'last' }],
        isUnique: false,
        where: EXPECTED_PREDICATES[name],
        concurrently: true,
        method: 'btree',
        with: {},
      });
    }
    for (const name of EXISTING_INDEXES) {
      expect(snapshotIndexes?.[name]).toBeDefined();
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('matches the backfill candidate predicates and keeps soft-delete exclusions', () => {
    const emailDomain = readBackfillSource('email-domain.ts');
    expect(emailDomain).toContain('isNull(kilocode_users.email_domain)');
    expect(emailDomain).toContain('isNull(kilocode_users.blocked_reason)');
    expect(emailDomain).toContain('goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)');

    const blockedAt = readBackfillSource('blocked-at.ts');
    expect(blockedAt).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(blockedAt).toContain('isNull(kilocode_users.blocked_at)');
    expect(blockedAt).toContain('goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)');

    const pepper = readBackfillSource('blocked-user-pepper.ts');
    expect(pepper).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(pepper).toContain('isNull(kilocode_users.api_token_pepper)');

    for (const prefix of GONE_OR_DELETING_PREFIXES) {
      expect(EXPECTED_PREDICATES[EMAIL_DOMAIN_INDEX]).toContain(`LIKE '${prefix}%'`);
      expect(EXPECTED_PREDICATES[BLOCKED_AT_INDEX]).toContain(`LIKE '${prefix}%'`);
    }
  });

  it('reduces backfill scan work to candidate rows only', () => {
    const rows: BackfillUserRow[] = [];
    for (let user = 0; user < 1000; user++) {
      rows.push({
        id: `user-${user}`,
        email_domain: `domain-${user}.example`,
        blocked_reason: null,
        blocked_at: '2026-01-01T00:00:00Z',
        api_token_pepper: `pepper-${user}`,
      });
    }
    for (let deleted = 0; deleted < 40; deleted++) {
      rows.push({
        id: `soft-deleted-${deleted}`,
        email_domain: null,
        blocked_reason: `soft-deleted at 2026-01-01T00:00:00Z (${deleted})`,
        blocked_at: deleted % 2 === 0 ? null : '2026-01-01T00:00:00Z',
        api_token_pepper: `rotated-${deleted}`,
      });
    }
    for (let deleting = 0; deleting < 10; deleting++) {
      rows.push({
        id: `deleting-${deleting}`,
        email_domain: null,
        blocked_reason: `deletion-in-progress at 2026-01-01T00:00:00Z (${deleting})`,
        blocked_at: null,
        api_token_pepper: `rotated-${deleting}`,
      });
    }
    for (let blocked = 0; blocked < 8; blocked++) {
      rows.push({
        id: `blocked-missing-at-${blocked}`,
        email_domain: `blocked-${blocked}.example`,
        blocked_reason: `abuse (${blocked})`,
        blocked_at: null,
        api_token_pepper: `pepper-blocked-${blocked}`,
      });
    }
    for (let blocked = 0; blocked < 6; blocked++) {
      rows.push({
        id: `blocked-missing-pepper-${blocked}`,
        email_domain: `blocked-${blocked}.example`,
        blocked_reason: `abuse (${blocked})`,
        blocked_at: '2026-01-01T00:00:00Z',
        api_token_pepper: null,
      });
    }
    for (let missing = 0; missing < 12; missing++) {
      rows.push({
        id: `missing-email-${missing}`,
        email_domain: null,
        blocked_reason: null,
        blocked_at: '2026-01-01T00:00:00Z',
        api_token_pepper: `pepper-missing-${missing}`,
      });
    }

    const indexes = indexDefinitions(schema.kilocode_users);
    const indexed = planBackfillScan(indexes, rows);
    const sequential = planBackfillScan(new Map(), rows);

    // 12 missing email domains + 8 missing blocked_at + 6 missing peppers.
    expect(indexed).toEqual({ rowsRead: 26, heapFetches: 0, total: 26 });
    expect(sequential).toEqual({ rowsRead: 1076 * 3, heapFetches: 1076 * 3, total: 1076 * 6 });
    expect(indexed.total).toBeLessThan(sequential.total);
  });
});
