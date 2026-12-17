/**
 * Guards the concurrent partial indexes for the daily user backfill cron:
 * email domain, blocked_at, blocked user pepper, and safety identifiers. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';
import { GONE_OR_DELETING_BLOCK_REASON_PREFIXES } from './user-soft-delete-reasons';

const MIGRATION_TAG = '0490_kilocode_users_backfill_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

function findIndexDefinition(table: PgTable, name: string) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const index = config.indexes.find(candidate => candidate.config.name === name);
  if (!index) return null;
  const where = index.config.where;
  return {
    columns: index.config.columns.map(column => (column as { name: string }).name),
    unique: index.config.unique,
    concurrently: index.config.concurrently,
    where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
  };
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readBackfillSource(fileName: string): string {
  return fs.readFileSync(
    path.join(__dirname, '../../../apps/web/src/lib/backfills', fileName),
    'utf-8'
  );
}

const goneOrDeletingPredicate = `"kilocode_users"."blocked_reason" LIKE '${GONE_OR_DELETING_BLOCK_REASON_PREFIXES[0]}%' OR "kilocode_users"."blocked_reason" LIKE '${GONE_OR_DELETING_BLOCK_REASON_PREFIXES[1]}%'`;

const BACKFILL_INDEXES = [
  {
    name: 'IDX_kilocode_users_email_domain_backfill',
    where: `"kilocode_users"."email_domain" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR NOT (${goneOrDeletingPredicate}))`,
    source: 'email-domain.ts',
    candidates: 7,
  },
  {
    name: 'IDX_kilocode_users_blocked_at_backfill',
    where: `"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."blocked_at" IS NULL AND NOT (${goneOrDeletingPredicate})`,
    source: 'blocked-at.ts',
    candidates: 3,
  },
  {
    name: 'IDX_kilocode_users_blocked_user_pepper_backfill',
    where: `"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."api_token_pepper" IS NULL`,
    source: 'blocked-user-pepper.ts',
    candidates: 2,
  },
  {
    name: 'IDX_kilocode_users_safety_identifiers_backfill',
    where: `"kilocode_users"."openrouter_upstream_safety_identifier" IS NULL OR "kilocode_users"."openrouter_downstream_safety_identifier" IS NULL OR "kilocode_users"."vercel_downstream_safety_identifier" IS NULL`,
    source: 'safety-identifiers.ts',
    candidates: 1,
  },
] as const;

describe('kilocode_users backfill partial indexes', () => {
  it('declares all four backfill indexes as concurrent on (id) in the schema', () => {
    for (const definition of BACKFILL_INDEXES) {
      expect(findIndexDefinition(schema.kilocode_users, definition.name)).toEqual({
        columns: ['id'],
        unique: false,
        concurrently: true,
        where: {
          sql: definition.where,
          params: [],
        },
      });
    }
  });

  it('keeps the existing indexes, unique constraints, and check constraints unchanged', () => {
    const users = getTableConfig(schema.kilocode_users);
    const indexNames = users.indexes.map(index => index.config.name);

    for (const existing of [
      'IDX_kilocode_users_normalized_email',
      'IDX_kilocode_users_blocked_at',
      'IDX_kilocode_users_email_domain',
      'IDX_kilocode_users_stripe_customer_id',
      'IDX_kilocode_users_lower_google_user_email',
      'UQ_kilocode_users_openrouter_upstream_safety_identifier',
      'UQ_kilocode_users_openrouter_downstream_safety_identifier',
      'UQ_kilocode_users_vercel_downstream_safety_identifier',
    ]) {
      expect(indexNames).toContain(existing);
    }

    expect(users.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_b1afacbcf43f2c7c4cb9f7e7faa',
    ]);
    const appStoreTokenColumn = schema.kilocode_users.app_store_account_token as unknown as {
      config: { isUnique?: boolean; uniqueName?: string };
    };
    expect(appStoreTokenColumn.config).toMatchObject({
      isUnique: true,
      uniqueName: 'kilocode_users_app_store_account_token_unique',
    });
    expect(users.checks.map(constraint => constraint.name)).toEqual([
      'blocked_reason_not_empty',
      'kilocode_users_is_super_admin_requires_admin_check',
      'kilocode_users_can_view_sessions_requires_admin_check',
      'kilocode_users_can_manage_credits_requires_admin_check',
      'kilocode_users_can_export_api_request_logs_requires_admin_check',
    ]);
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

  it('links the generated snapshot to the previous migration', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    for (const earlier of journal.entries.slice(0, entry.idx)) {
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
    const indexes = Object.keys(currentSnapshot.tables['public.kilocode_users']?.indexes ?? {});
    for (const definition of BACKFILL_INDEXES) {
      expect(indexes).toContain(definition.name);
    }
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());

    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      ...BACKFILL_INDEXES.flatMap(definition => [
        `DROP INDEX CONCURRENTLY IF EXISTS "${definition.name}";`,
        `CREATE INDEX CONCURRENTLY "${definition.name}" ON "kilocode_users" USING btree ("id") WHERE ${definition.where};`,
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

  it('keeps the backfill queries semantically aligned with the partial index predicates', () => {
    const emailDomain = readBackfillSource('email-domain.ts');
    expect(emailDomain).toContain('isNull(kilocode_users.email_domain)');
    expect(emailDomain).toContain('isNull(kilocode_users.blocked_reason)');
    expect(emailDomain).toContain(
      'not(goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason))'
    );

    const blockedAt = readBackfillSource('blocked-at.ts');
    expect(blockedAt).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(blockedAt).toContain('isNull(kilocode_users.blocked_at)');
    expect(blockedAt).toContain(
      'not(goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason))'
    );

    const blockedUserPepper = readBackfillSource('blocked-user-pepper.ts');
    expect(blockedUserPepper).toContain('isNotNull(kilocode_users.blocked_reason)');
    expect(blockedUserPepper).toContain('isNull(kilocode_users.api_token_pepper)');

    const safetyIdentifiers = readBackfillSource('safety-identifiers.ts');
    expect(safetyIdentifiers).toContain(
      'isNull(kilocode_users.openrouter_upstream_safety_identifier)'
    );
    expect(safetyIdentifiers).toContain(
      'isNull(kilocode_users.openrouter_downstream_safety_identifier)'
    );
    expect(safetyIdentifiers).toContain(
      'isNull(kilocode_users.vercel_downstream_safety_identifier)'
    );
  });

  it('scans only sparse candidates for each daily backfill', () => {
    const users = getTableConfig(schema.kilocode_users);
    const indexNames = new Set(users.indexes.map(index => index.config.name));
    const totalTableRows = 1_000_000;

    // Structural work count: each predicate scans either its sparse candidate
    // set when a matching partial index exists or the whole table when it does not.
    const workPerRun = BACKFILL_INDEXES.map(definition =>
      indexNames.has(definition.name) ? definition.candidates : totalTableRows
    );

    expect(workPerRun).toEqual(BACKFILL_INDEXES.map(definition => definition.candidates));
    expect(workPerRun.reduce((total, work) => total + work, 0)).toBeLessThan(totalTableRows);
  });
});
