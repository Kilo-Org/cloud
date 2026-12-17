/**
 * Guards the concurrent partial indexes for the daily `kilocode_users` backfills:
 * `email_domain`, `blocked_at`, `blocked_user_pepper`, and `safety_identifiers`.
 * Like `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0487_kilocode_users_backfill_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

const GONE_OR_DELETING_SQL =
  '"kilocode_users"."blocked_reason" LIKE \'soft-deleted at %\' OR "kilocode_users"."blocked_reason" LIKE \'deletion-in-progress at %\'';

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

describe('kilocode_users backfill partial indexes', () => {
  it('declares all four backfill indexes as concurrent partial indexes on id', () => {
    const expected = {
      IDX_kilocode_users_email_domain_backfill: `"kilocode_users"."email_domain" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR NOT (${GONE_OR_DELETING_SQL}))`,
      IDX_kilocode_users_blocked_at_backfill: `"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."blocked_at" IS NULL AND NOT (${GONE_OR_DELETING_SQL})`,
      IDX_kilocode_users_blocked_user_pepper_backfill:
        '"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."api_token_pepper" IS NULL',
      IDX_kilocode_users_safety_identifiers_backfill:
        '"kilocode_users"."openrouter_upstream_safety_identifier" IS NULL OR "kilocode_users"."openrouter_downstream_safety_identifier" IS NULL OR "kilocode_users"."vercel_downstream_safety_identifier" IS NULL',
    };

    for (const [name, whereSql] of Object.entries(expected)) {
      expect(findIndexDefinition(schema.kilocode_users, name)).toEqual({
        columns: ['id'],
        unique: false,
        concurrently: true,
        where: { sql: whereSql, params: [] },
      });
    }
  });

  it('keeps the existing indexes, unique constraints, and checks unchanged', () => {
    const users = getTableConfig(schema.kilocode_users);
    expect(users.indexes.map(index => index.config.name)).toEqual(
      expect.arrayContaining([
        'UQ_kilocode_users_user_numeric_id',
        'IDX_kilocode_users_anthropic_user_profile_id',
        'IDX_kilocode_users_signup_ip_created_at',
        'IDX_kilocode_users_next_credit_expiration_at',
        'IDX_kilocode_users_blocked_at',
        'IDX_kilocode_users_blocked_by_kilo_user_id',
        'IDX_kilocode_users_external_id',
        'UQ_kilocode_users_openrouter_upstream_safety_identifier',
        'UQ_kilocode_users_openrouter_downstream_safety_identifier',
        'UQ_kilocode_users_vercel_downstream_safety_identifier',
        'IDX_kilocode_users_normalized_email',
        'IDX_kilocode_users_lower_google_user_email',
        'IDX_kilocode_users_email_domain',
        'IDX_kilocode_users_stripe_customer_id',
      ])
    );
    expect(users.columns.find(column => column.name === 'app_store_account_token')?.isUnique).toBe(
      true
    );
    expect(users.uniqueConstraints.map(constraint => constraint.name)).toEqual(
      expect.arrayContaining(['UQ_b1afacbcf43f2c7c4cb9f7e7faa'])
    );
    expect(users.checks.map(constraint => constraint.name)).toEqual(
      expect.arrayContaining([
        'blocked_reason_not_empty',
        'kilocode_users_is_super_admin_requires_admin_check',
        'kilocode_users_can_view_sessions_requires_admin_check',
        'kilocode_users_can_manage_credits_requires_admin_check',
        'kilocode_users_can_export_api_request_logs_requires_admin_check',
      ])
    );
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as {
      entries: { idx: number; when: number; tag: string }[];
    };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_email_domain_backfill";',
      `CREATE INDEX CONCURRENTLY "IDX_kilocode_users_email_domain_backfill" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."email_domain" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR NOT (${GONE_OR_DELETING_SQL}));`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_blocked_at_backfill";',
      `CREATE INDEX CONCURRENTLY "IDX_kilocode_users_blocked_at_backfill" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."blocked_at" IS NULL AND NOT (${GONE_OR_DELETING_SQL});`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_blocked_user_pepper_backfill";',
      'CREATE INDEX CONCURRENTLY "IDX_kilocode_users_blocked_user_pepper_backfill" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."api_token_pepper" IS NULL;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_safety_identifiers_backfill";',
      'CREATE INDEX CONCURRENTLY "IDX_kilocode_users_safety_identifiers_backfill" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."openrouter_upstream_safety_identifier" IS NULL OR "kilocode_users"."openrouter_downstream_safety_identifier" IS NULL OR "kilocode_users"."vercel_downstream_safety_identifier" IS NULL;',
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
});
