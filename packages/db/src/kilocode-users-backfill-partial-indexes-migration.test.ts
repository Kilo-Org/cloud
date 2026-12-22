/**
 * Guards the four concurrent partial indexes that cover the daily user backfill
 * candidate predicates in `apps/web/src/lib/backfills`:
 * `normalizedEmailBackfillCandidates`, `emailDomainBackfillCandidates`,
 * `blockedAtBackfillCandidates`, and `blockedUserPepperBackfillCandidates`.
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

const MIGRATION_TAG = '0557_kilocode_users_backfill_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PREVIOUS_TAG = '0556_backfill_raced_yearly_upgrade_issuance_source';

const GONE_OR_DELETING_PREDICATE =
  '"kilocode_users"."blocked_reason" IS NULL OR NOT ("kilocode_users"."blocked_reason" LIKE \'soft-deleted at %\' OR "kilocode_users"."blocked_reason" LIKE \'deletion-in-progress at %\')';

type BackfillUserRow = {
  id: string;
  normalized_email: string | null;
  email_domain: string | null;
  blocked_reason: string | null;
  blocked_at: string | null;
  api_token_pepper: string | null;
};

function isGoneOrDeleting(reason: string | null): boolean {
  return (
    reason !== null &&
    (reason.startsWith('soft-deleted at ') || reason.startsWith('deletion-in-progress at '))
  );
}

type BackfillIndexSpec = {
  name: string;
  where: string;
  isCandidate: (row: BackfillUserRow) => boolean;
};

const BACKFILL_INDEXES: BackfillIndexSpec[] = [
  {
    name: 'IDX_kilocode_users_missing_normalized_email',
    where: `"kilocode_users"."normalized_email" IS NULL AND (${GONE_OR_DELETING_PREDICATE})`,
    isCandidate: row => row.normalized_email === null && !isGoneOrDeleting(row.blocked_reason),
  },
  {
    name: 'IDX_kilocode_users_missing_email_domain',
    where: `"kilocode_users"."email_domain" IS NULL AND (${GONE_OR_DELETING_PREDICATE})`,
    isCandidate: row => row.email_domain === null && !isGoneOrDeleting(row.blocked_reason),
  },
  {
    name: 'IDX_kilocode_users_missing_blocked_at',
    where: `"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."blocked_at" IS NULL AND (${GONE_OR_DELETING_PREDICATE})`,
    isCandidate: row =>
      row.blocked_reason !== null &&
      row.blocked_at === null &&
      !isGoneOrDeleting(row.blocked_reason),
  },
  {
    name: 'IDX_kilocode_users_missing_blocked_user_pepper',
    where:
      '"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."api_token_pepper" IS NULL',
    isCandidate: row => row.blocked_reason !== null && row.api_token_pepper === null,
  },
];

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

function readBackfillSource(relativePath: string): string {
  return fs.readFileSync(
    path.join(__dirname, '../../../apps/web/src/lib/backfills', relativePath),
    'utf-8'
  );
}

/**
 * Counts rows the planner must read to answer both the missing count and the
 * backfill batch queries. Without a matching partial index on `(id)` the whole
 * table is sequentially scanned and every row is heap-fetched; with it only
 * candidate rows are read and the projected `id` comes from the index.
 */
function planBackfillScan(
  index: { columns: IndexColumn[]; where: string | null } | undefined,
  spec: BackfillIndexSpec,
  rows: BackfillUserRow[]
) {
  const matchesPredicate =
    index?.where === spec.where && index.columns.length === 1 && index.columns[0]?.name === 'id';
  if (!matchesPredicate) {
    return { rowsRead: rows.length, heapFetches: rows.length, total: rows.length * 2 };
  }
  const candidates = rows.filter(spec.isCandidate);
  return { rowsRead: candidates.length, heapFetches: 0, total: candidates.length };
}

function buildRows(): BackfillUserRow[] {
  const rows: BackfillUserRow[] = [];
  for (let user = 0; user < 1000; user++) {
    rows.push({
      id: `normal-${user}`,
      normalized_email: `User${user}@Example.com`,
      email_domain: 'example.com',
      blocked_reason: null,
      blocked_at: null,
      api_token_pepper: `pepper-${user}`,
    });
  }
  for (let index = 0; index < 5; index++) {
    rows.push({
      id: `normalized-${index}`,
      normalized_email: null,
      email_domain: 'example.com',
      blocked_reason: null,
      blocked_at: null,
      api_token_pepper: `pepper-normalized-${index}`,
    });
    rows.push({
      id: `domain-${index}`,
      normalized_email: 'user@example.com',
      email_domain: null,
      blocked_reason: null,
      blocked_at: null,
      api_token_pepper: `pepper-domain-${index}`,
    });
    rows.push({
      id: `blocked-at-${index}`,
      normalized_email: 'user@example.com',
      email_domain: 'example.com',
      blocked_reason: 'fraud',
      blocked_at: null,
      api_token_pepper: `pepper-blocked-at-${index}`,
    });
    rows.push({
      id: `blocked-pepper-${index}`,
      normalized_email: 'user@example.com',
      email_domain: 'example.com',
      blocked_reason: 'fraud',
      blocked_at: '2026-01-01T00:00:00.000Z',
      api_token_pepper: null,
    });
  }
  for (let index = 0; index < 7; index++) {
    rows.push({
      id: `soft-deleted-${index}`,
      normalized_email: null,
      email_domain: null,
      blocked_reason: `soft-deleted at 2026-01-0${index + 1}T00:00:00.000Z`,
      blocked_at: null,
      api_token_pepper: `pepper-soft-deleted-${index}`,
    });
  }
  for (let index = 0; index < 3; index++) {
    rows.push({
      id: `deleting-${index}`,
      normalized_email: null,
      email_domain: null,
      blocked_reason: `deletion-in-progress at 2026-01-0${index + 1}T00:00:00.000Z`,
      blocked_at: null,
      api_token_pepper: `pepper-deleting-${index}`,
    });
  }
  return rows;
}

describe('kilocode_users backfill partial indexes', () => {
  it('declares each concurrent partial index on (id) with the matching predicate', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    for (const spec of BACKFILL_INDEXES) {
      expect(indexes.get(spec.name)).toEqual({
        columns: [{ name: 'id', order: 'asc', nulls: 'last' }],
        unique: false,
        concurrently: true,
        where: spec.where,
      });
    }
  });

  it('keeps existing kilocode_users backfill indexes intact', () => {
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
    });
    expect(indexes.get('IDX_kilocode_users_email_domain')).toMatchObject({
      columns: [{ name: 'email_domain' }],
    });
    expect(indexes.get('IDX_kilocode_users_blocked_at')).toMatchObject({
      columns: [{ name: 'blocked_at' }],
    });
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(557);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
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
    const snapshotIndexes = currentSnapshot.tables['public.kilocode_users']?.indexes;
    for (const spec of BACKFILL_INDEXES) {
      expect(snapshotIndexes?.[spec.name]).toEqual({
        name: spec.name,
        columns: [{ expression: 'id', isExpression: false, asc: true, nulls: 'last' }],
        isUnique: false,
        where: spec.where,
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
      ...BACKFILL_INDEXES.flatMap(spec => [
        `DROP INDEX CONCURRENTLY IF EXISTS "${spec.name}";`,
        `CREATE INDEX CONCURRENTLY "${spec.name}" ON "kilocode_users" USING btree ("id") WHERE ${spec.where};`,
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

  it('matches the backfill candidate predicates in the application source', () => {
    const emailSource = readBackfillSource('email-candidates.ts');
    expect(emailSource).toContain('isNull(kilocode_users.normalized_email)');
    expect(emailSource).toContain('isNull(kilocode_users.email_domain)');
    expect(emailSource).toContain(
      'not(goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason))'
    );

    const blockedAtSource = readBackfillSource('blocked-at.ts');
    expect(blockedAtSource).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(blockedAtSource).toContain('isNull(kilocode_users.blocked_at)');
    expect(blockedAtSource).toContain(
      'not(goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason))'
    );

    const pepperSource = readBackfillSource('blocked-user-pepper.ts');
    expect(pepperSource).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(pepperSource).toContain('isNull(kilocode_users.api_token_pepper)');

    const reasonsSource = fs.readFileSync(
      path.join(__dirname, 'user-soft-delete-reasons.ts'),
      'utf-8'
    );
    expect(reasonsSource).toContain("SOFT_DELETED_BLOCK_REASON_PREFIX = 'soft-deleted at '");
    expect(reasonsSource).toContain(
      "DELETION_IN_PROGRESS_BLOCK_REASON_PREFIX = 'deletion-in-progress at '"
    );
  });

  it('reduces backfill scan work to candidate rows only and excludes soft-deleted users', () => {
    const rows = buildRows();
    const indexes = indexDefinitions(schema.kilocode_users);

    for (const spec of BACKFILL_INDEXES) {
      const indexed = planBackfillScan(indexes.get(spec.name), spec, rows);
      const sequential = planBackfillScan(undefined, spec, rows);

      expect(indexed).toEqual({ rowsRead: 5, heapFetches: 0, total: 5 });
      expect(sequential).toEqual({ rowsRead: 1030, heapFetches: 1030, total: 2060 });
      expect(indexed.total).toBeLessThan(sequential.total);
    }

    const softDeleted = rows.filter(row => row.id.startsWith('soft-deleted-'));
    const deleting = rows.filter(row => row.id.startsWith('deleting-'));
    for (const row of [...softDeleted, ...deleting]) {
      expect(isGoneOrDeleting(row.blocked_reason)).toBe(true);
      for (const spec of BACKFILL_INDEXES.slice(0, 3)) {
        expect(spec.isCandidate(row)).toBe(false);
      }
    }
  });
});
