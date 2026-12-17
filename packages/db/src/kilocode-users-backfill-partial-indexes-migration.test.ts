/**
 * Guards the concurrent partial indexes for the daily user backfill candidate
 * predicates on `kilocode_users`:
 * - `IDX_kilocode_users_missing_email_domain`
 * - `IDX_kilocode_users_missing_blocked_at`
 * - `IDX_kilocode_users_missing_blocked_user_pepper`
 *
 * Like `migration-journal.test.ts`, this reads generated files, schema
 * definitions, and source modules only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';
import {
  DELETION_IN_PROGRESS_BLOCK_REASON_PREFIX,
  SOFT_DELETED_BLOCK_REASON_PREFIX,
} from './user-soft-delete-reasons';

const MIGRATION_TAG = '0500_kilocode_users_backfill_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const EMAIL_DOMAIN_INDEX = 'IDX_kilocode_users_missing_email_domain';
const BLOCKED_AT_INDEX = 'IDX_kilocode_users_missing_blocked_at';
const BLOCKED_USER_PEPPER_INDEX = 'IDX_kilocode_users_missing_blocked_user_pepper';
const NEW_INDEX_NAMES = [EMAIL_DOMAIN_INDEX, BLOCKED_AT_INDEX, BLOCKED_USER_PEPPER_INDEX];
const EXISTING_INDEXES = [
  'IDX_kilocode_users_normalized_email',
  'IDX_kilocode_users_email_domain',
  'IDX_kilocode_users_blocked_at',
  'IDX_kilocode_users_missing_safety_identifiers',
];

const GONE_OR_DELETING_PREDICATE = `"kilocode_users"."blocked_reason" LIKE '${SOFT_DELETED_BLOCK_REASON_PREFIX}%' OR "kilocode_users"."blocked_reason" LIKE '${DELETION_IN_PROGRESS_BLOCK_REASON_PREFIX}%'`;
const EMAIL_DOMAIN_PREDICATE = `"kilocode_users"."email_domain" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR NOT (${GONE_OR_DELETING_PREDICATE}))`;
const BLOCKED_AT_PREDICATE = `"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."blocked_at" IS NULL AND NOT (${GONE_OR_DELETING_PREDICATE})`;
const BLOCKED_USER_PEPPER_PREDICATE = `"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."api_token_pepper" IS NULL`;

const PREDICATES = new Map([
  [EMAIL_DOMAIN_INDEX, EMAIL_DOMAIN_PREDICATE],
  [BLOCKED_AT_INDEX, BLOCKED_AT_PREDICATE],
  [BLOCKED_USER_PEPPER_INDEX, BLOCKED_USER_PEPPER_PREDICATE],
]);

type IndexColumn = { name: string; order?: string; nulls?: string };
type ColumnIndexConfig = { order?: string; nulls?: string };
type IndexDefinition = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean;
  where: string | null;
};

type SnapshotTable = {
  columns?: Record<string, unknown>;
  checks?: Record<string, unknown>;
  foreignKeys?: Record<string, unknown>;
  indexes: Record<string, unknown>;
};

type Snapshot = {
  id: string;
  prevId: string;
  tables: Record<string, SnapshotTable>;
};

function indexDefinitions(table: PgTable): Map<string, IndexDefinition> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map((index): [string, IndexDefinition] => {
      const name = index.config.name;
      if (!name) {
        throw new Error('Expected kilocode_users index to have a name');
      }
      const where = index.config.where;
      return [
        name,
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
          unique: index.config.unique ?? false,
          concurrently: index.config.concurrently ?? false,
          where: where ? dialect.sqlToQuery(where).sql : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readSnapshot(idx: number): Snapshot {
  return JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        'migrations',
        'meta',
        `${idx.toString().padStart(4, '0')}_snapshot.json`
      ),
      'utf-8'
    )
  ) as Snapshot;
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

function isGoneOrDeleting(reason: string | null): boolean {
  return (
    reason !== null &&
    (reason.startsWith(SOFT_DELETED_BLOCK_REASON_PREFIX) ||
      reason.startsWith(DELETION_IN_PROGRESS_BLOCK_REASON_PREFIX))
  );
}

function isEmailDomainCandidate(row: BackfillUserRow): boolean {
  return row.email_domain === null && !isGoneOrDeleting(row.blocked_reason);
}

function isBlockedAtCandidate(row: BackfillUserRow): boolean {
  return (
    row.blocked_reason !== null && row.blocked_at === null && !isGoneOrDeleting(row.blocked_reason)
  );
}

function isBlockedUserPepperCandidate(row: BackfillUserRow): boolean {
  return row.blocked_reason !== null && row.api_token_pepper === null;
}

function matchesPartialIndex(index: IndexDefinition | undefined, expectedWhere: string): boolean {
  return (
    index !== undefined &&
    index.columns.length === 1 &&
    index.columns[0]?.name === 'id' &&
    index.unique === false &&
    index.concurrently === true &&
    index.where === expectedWhere
  );
}

/**
 * Counts rows the planner must read for the candidate count and batch queries.
 * Without the matching partial index the query falls back to scanning the full
 * table (or every null `email_domain` for the existing non-partial index); with
 * it, only candidate rows are read.
 */
function planBackfillScan(
  index: IndexDefinition | undefined,
  expectedWhere: string,
  rows: BackfillUserRow[],
  fallbackRows: BackfillUserRow[],
  isCandidate: (row: BackfillUserRow) => boolean
) {
  if (!matchesPartialIndex(index, expectedWhere)) {
    return {
      rowsRead: fallbackRows.length,
      heapFetches: fallbackRows.length,
      total: fallbackRows.length * 2,
    };
  }
  const candidates = rows.filter(isCandidate);
  return { rowsRead: candidates.length, heapFetches: 0, total: candidates.length };
}

describe('kilocode_users backfill partial indexes', () => {
  it('declares all three concurrent partial indexes on (id) with matching predicates', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    for (const name of NEW_INDEX_NAMES) {
      expect(indexes.get(name)).toEqual({
        columns: [{ name: 'id', order: 'asc', nulls: 'last' }],
        unique: false,
        concurrently: true,
        where: PREDICATES.get(name),
      });
    }

    for (const predicate of [EMAIL_DOMAIN_PREDICATE, BLOCKED_AT_PREDICATE]) {
      expect(predicate).toContain(`LIKE '${SOFT_DELETED_BLOCK_REASON_PREFIX}%'`);
      expect(predicate).toContain(`LIKE '${DELETION_IN_PROGRESS_BLOCK_REASON_PREFIX}%'`);
    }
  });

  it('keeps existing columns, check constraints, and indexes intact', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get('IDX_kilocode_users_normalized_email')).toEqual({
      columns: [{ name: 'normalized_email', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: false,
      where: null,
    });
    expect(indexes.get('IDX_kilocode_users_email_domain')).toEqual({
      columns: [{ name: 'email_domain', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: false,
      where: null,
    });
    expect(indexes.get('IDX_kilocode_users_blocked_at')).toEqual({
      columns: [{ name: 'blocked_at', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: false,
      where: null,
    });
    expect(indexes.get('IDX_kilocode_users_missing_safety_identifiers')).toEqual({
      columns: [{ name: 'id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where:
        '"kilocode_users"."openrouter_upstream_safety_identifier" IS NULL OR "kilocode_users"."openrouter_downstream_safety_identifier" IS NULL OR "kilocode_users"."vercel_downstream_safety_identifier" IS NULL',
    });

    const tableConfig = getTableConfig(schema.kilocode_users);
    const columnNames = tableConfig.columns.map(column => column.name);
    for (const column of [
      'id',
      'email_domain',
      'normalized_email',
      'blocked_reason',
      'blocked_at',
      'api_token_pepper',
      'openrouter_upstream_safety_identifier',
      'openrouter_downstream_safety_identifier',
      'vercel_downstream_safety_identifier',
    ]) {
      expect(columnNames).toContain(column);
    }
    const checkNames = tableConfig.checks.map(check => check.name);
    expect(checkNames).toContain('blocked_reason_not_empty');
    expect(checkNames).toContain('kilocode_users_is_super_admin_requires_admin_check');
    expect(checkNames).toContain('kilocode_users_can_view_sessions_requires_admin_check');
    expect(checkNames).toContain('kilocode_users_can_manage_credits_requires_admin_check');
    expect(checkNames).toContain('kilocode_users_can_export_api_request_logs_requires_admin_check');
  });

  it('links the generated snapshot to the previous migration and preserves existing schema', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(500);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const entryPosition = journal.entries.indexOf(entry);
    const previous = journal.entries[entryPosition - 1];
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0499_github_signing_kms');
    for (const earlier of journal.entries.slice(0, entryPosition)) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);

    const previousTable = previousSnapshot.tables['public.kilocode_users'];
    const currentTable = currentSnapshot.tables['public.kilocode_users'];
    if (!previousTable || !currentTable) throw new Error('missing kilocode_users snapshot table');

    expect(currentTable.columns).toEqual(previousTable.columns);
    expect(currentTable.checks).toEqual(previousTable.checks);
    expect(currentTable.foreignKeys).toEqual(previousTable.foreignKeys);
    for (const [name, definition] of Object.entries(previousTable.indexes)) {
      expect(currentTable.indexes[name]).toEqual(definition);
    }
    expect(
      Object.keys(currentTable.indexes).filter(name => !(name in previousTable.indexes))
    ).toEqual(NEW_INDEX_NAMES);

    for (const name of NEW_INDEX_NAMES) {
      expect(currentTable.indexes[name]).toEqual({
        name,
        columns: [{ expression: 'id', isExpression: false, asc: true, nulls: 'last' }],
        isUnique: false,
        where: PREDICATES.get(name),
        concurrently: true,
        method: 'btree',
        with: {},
      });
    }
    for (const name of EXISTING_INDEXES) {
      expect(currentTable.indexes[name]).toBeDefined();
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${BLOCKED_USER_PEPPER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${BLOCKED_USER_PEPPER_INDEX}" ON "kilocode_users" USING btree ("id") WHERE ${BLOCKED_USER_PEPPER_PREDICATE};`,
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

  it('matches the backfill candidate predicates and soft-delete reason prefixes', () => {
    const emailSource = readBackfillSource('email-domain.ts');
    expect(emailSource).toContain('isNull(kilocode_users.email_domain)');
    expect(emailSource).toContain('isNull(kilocode_users.blocked_reason)');
    expect(emailSource).toContain('goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)');

    const blockedAtSource = readBackfillSource('blocked-at.ts');
    expect(blockedAtSource).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(blockedAtSource).toContain('isNull(kilocode_users.blocked_at)');
    expect(blockedAtSource).toContain(
      'goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)'
    );

    const pepperSource = readBackfillSource('blocked-user-pepper.ts');
    expect(pepperSource).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(pepperSource).toContain('isNull(kilocode_users.api_token_pepper)');
    expect(pepperSource).not.toContain('goneOrDeletingBlockedReasonSql');

    const softDeleteSource = fs.readFileSync(path.join(__dirname, 'user-soft-delete.ts'), 'utf-8');
    expect(softDeleteSource).toContain('GONE_OR_DELETING_BLOCK_REASON_PREFIXES');
    expect(softDeleteSource).toContain('like(column');
  });

  it('reduces scan work for every daily backfill candidate query', () => {
    const rows: BackfillUserRow[] = [];
    for (let user = 0; user < 1000; user++) {
      rows.push({
        id: `user-${user}`,
        email_domain: 'example.com',
        blocked_reason: null,
        blocked_at: null,
        api_token_pepper: 'pepper',
      });
    }
    for (let user = 0; user < 500; user++) {
      rows.push({
        id: `soft-deleted-${user}`,
        email_domain: null,
        blocked_reason: `${SOFT_DELETED_BLOCK_REASON_PREFIX}2026-01-01T00:00:00.000Z`,
        blocked_at: null,
        api_token_pepper: 'pepper',
      });
    }
    for (let user = 0; user < 100; user++) {
      rows.push({
        id: `deleting-${user}`,
        email_domain: null,
        blocked_reason: `${DELETION_IN_PROGRESS_BLOCK_REASON_PREFIX}2026-01-01T00:00:00.000Z`,
        blocked_at: null,
        api_token_pepper: 'pepper',
      });
    }
    for (let user = 0; user < 25; user++) {
      rows.push({
        id: `missing-blocked-at-${user}`,
        email_domain: 'example.com',
        blocked_reason: 'abuse',
        blocked_at: null,
        api_token_pepper: 'pepper',
      });
    }
    for (let user = 0; user < 10; user++) {
      rows.push({
        id: `missing-pepper-${user}`,
        email_domain: 'example.com',
        blocked_reason: 'abuse',
        blocked_at: '2026-01-01T00:00:00.000Z',
        api_token_pepper: null,
      });
    }
    for (let user = 0; user < 15; user++) {
      rows.push({
        id: `missing-email-domain-${user}`,
        email_domain: null,
        blocked_reason: user % 2 === 0 ? null : 'abuse',
        blocked_at: '2026-01-01T00:00:00.000Z',
        api_token_pepper: 'pepper',
      });
    }

    const indexes = indexDefinitions(schema.kilocode_users);
    const nullEmailDomainRows = rows.filter(row => row.email_domain === null);

    const emailIndexed = planBackfillScan(
      indexes.get(EMAIL_DOMAIN_INDEX),
      EMAIL_DOMAIN_PREDICATE,
      rows,
      nullEmailDomainRows,
      isEmailDomainCandidate
    );
    const emailSequential = planBackfillScan(
      undefined,
      EMAIL_DOMAIN_PREDICATE,
      rows,
      nullEmailDomainRows,
      isEmailDomainCandidate
    );
    expect(emailIndexed).toEqual({ rowsRead: 15, heapFetches: 0, total: 15 });
    expect(emailSequential).toEqual({ rowsRead: 615, heapFetches: 615, total: 1230 });
    expect(emailIndexed.total).toBeLessThan(emailSequential.total);

    const blockedAtIndexed = planBackfillScan(
      indexes.get(BLOCKED_AT_INDEX),
      BLOCKED_AT_PREDICATE,
      rows,
      rows,
      isBlockedAtCandidate
    );
    const blockedAtSequential = planBackfillScan(
      undefined,
      BLOCKED_AT_PREDICATE,
      rows,
      rows,
      isBlockedAtCandidate
    );
    expect(blockedAtIndexed).toEqual({ rowsRead: 25, heapFetches: 0, total: 25 });
    expect(blockedAtSequential).toEqual({ rowsRead: 1650, heapFetches: 1650, total: 3300 });
    expect(blockedAtIndexed.total).toBeLessThan(blockedAtSequential.total);

    const pepperIndexed = planBackfillScan(
      indexes.get(BLOCKED_USER_PEPPER_INDEX),
      BLOCKED_USER_PEPPER_PREDICATE,
      rows,
      rows,
      isBlockedUserPepperCandidate
    );
    const pepperSequential = planBackfillScan(
      undefined,
      BLOCKED_USER_PEPPER_PREDICATE,
      rows,
      rows,
      isBlockedUserPepperCandidate
    );
    expect(pepperIndexed).toEqual({ rowsRead: 10, heapFetches: 0, total: 10 });
    expect(pepperSequential).toEqual({ rowsRead: 1650, heapFetches: 1650, total: 3300 });
    expect(pepperIndexed.total).toBeLessThan(pepperSequential.total);
  });
});
