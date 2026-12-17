/**
 * Guards the concurrent partial in-flight owner indexes added to
 * `cloud_agent_code_reviews`: one per owner branch, covering the active-work
 * count and candidate reservation queries run under the per-owner dispatch
 * advisory lock. Like `migration-journal.test.ts` this reads the generated
 * files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0486_cloud_agent_code_reviews_in_flight_owner_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions() {
  const config = getTableConfig(schema.cloud_agent_code_reviews);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => (column as { name: string }).name),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readWebSource(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '../../../apps/web/src/lib', relativePath), 'utf-8');
}

describe('cloud_agent_code_reviews in-flight owner indexes', () => {
  it('declares both partial in-flight owner indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions();

    const org = indexes.get('idx_cloud_agent_code_reviews_org_in_flight');
    expect(org?.columns).toEqual(['owned_by_organization_id', 'status', 'created_at']);
    expect(org?.unique).toBe(false);
    expect(org?.concurrently).toBe(true);
    expect(org?.where?.params).toEqual([]);
    expect(org?.where?.sql).toBe(
      '"cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN (\'pending\', \'queued\', \'running\')'
    );

    const user = indexes.get('idx_cloud_agent_code_reviews_user_in_flight');
    expect(user?.columns).toEqual(['owned_by_user_id', 'status', 'created_at']);
    expect(user?.unique).toBe(false);
    expect(user?.concurrently).toBe(true);
    expect(user?.where?.params).toEqual([]);
    expect(user?.where?.sql).toBe(
      '"cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN (\'pending\', \'queued\', \'running\')'
    );
  });

  it('keeps the existing indexes, unique indexes, and check constraints unchanged', () => {
    const config = getTableConfig(schema.cloud_agent_code_reviews);
    expect(config.indexes.map(index => index.config.name)).toEqual([
      'UQ_code_reviews_webhook_integration_repo_pr_sha_identity',
      'UQ_code_reviews_active_publisher_instance',
      'UQ_cloud_agent_code_reviews_user_manual_operation_key',
      'UQ_cloud_agent_code_reviews_org_manual_operation_key',
      'idx_cloud_agent_code_reviews_owned_by_org_id',
      'idx_cloud_agent_code_reviews_owned_by_user_id',
      'idx_cloud_agent_code_reviews_org_in_flight',
      'idx_cloud_agent_code_reviews_user_in_flight',
      'idx_cloud_agent_code_reviews_session_id',
      'idx_cloud_agent_code_reviews_cli_session_id',
      'idx_cloud_agent_code_reviews_status',
      'idx_cloud_agent_code_reviews_repo',
      'idx_cloud_agent_code_reviews_pr_number',
      'idx_cloud_agent_code_reviews_created_at',
      'idx_cloud_agent_code_reviews_pr_author_github_id',
      'idx_cloud_agent_code_reviews_completed_at',
      'idx_cloud_agent_code_reviews_started_at',
      'idx_cloud_agent_code_reviews_started_at_effective',
      'idx_cloud_agent_code_reviews_terminal_missing_completed_at',
    ]);

    const indexes = indexDefinitions();
    expect(indexes.get('idx_cloud_agent_code_reviews_owned_by_org_id')?.columns).toEqual([
      'owned_by_organization_id',
    ]);
    expect(indexes.get('idx_cloud_agent_code_reviews_owned_by_user_id')?.columns).toEqual([
      'owned_by_user_id',
    ]);
    expect(indexes.get('idx_cloud_agent_code_reviews_status')?.columns).toEqual(['status']);
    expect(indexes.get('UQ_code_reviews_active_publisher_instance')?.unique).toBe(true);

    const checks = config.checks.map(check => check.name);
    expect(checks).toEqual(['cloud_agent_code_reviews_owner_check']);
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
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_cloud_agent_code_reviews_org_in_flight";',
      'CREATE INDEX CONCURRENTLY "idx_cloud_agent_code_reviews_org_in_flight" ON "cloud_agent_code_reviews" USING btree ("owned_by_organization_id","status","created_at") WHERE "cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN (\'pending\', \'queued\', \'running\');',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_cloud_agent_code_reviews_user_in_flight";',
      'CREATE INDEX CONCURRENTLY "idx_cloud_agent_code_reviews_user_in_flight" ON "cloud_agent_code_reviews" USING btree ("owned_by_user_id","status","created_at") WHERE "cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN (\'pending\', \'queued\', \'running\');',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    // Strip the allowed concurrent forms; any remaining CREATE/DROP INDEX is a
    // blocking build, and no ALTER TABLE may touch the table.
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('matches the partial index predicates to the dispatch query predicates', () => {
    const dispatch = readWebSource('code-reviews/dispatch/dispatch-pending-reviews.ts');
    expect(dispatch).toContain('SELECT pg_advisory_xact_lock');
    expect(dispatch).toContain('eq(cloud_agent_code_reviews.owned_by_organization_id, owner.id)');
    expect(dispatch).toContain('eq(cloud_agent_code_reviews.owned_by_user_id, owner.id)');
    expect(dispatch).toContain(
      'activeCodeReviewWorkCondition(staleQueuedCutoff, staleRunningCutoff)'
    );
    expect(dispatch).toContain(
      'reconsiderableCodeReviewWorkCondition(staleQueuedCutoff, pendingCreatedAtWindow)'
    );
    expect(dispatch).toContain('cloud_agent_code_reviews.created_at');

    const constants = readWebSource('code-reviews/dispatch/dispatch-constants.ts');
    expect(constants).toContain("const PENDING_CODE_REVIEW_STATUS = 'pending' as const;");
    expect(constants).toContain("const QUEUED_CODE_REVIEW_STATUS = 'queued' as const;");
    expect(constants).toContain("const RUNNING_CODE_REVIEW_STATUS = 'running' as const;");
    expect(constants).toContain(
      'PENDING_CODE_REVIEW_STATUS,\n  QUEUED_CODE_REVIEW_STATUS,\n  RUNNING_CODE_REVIEW_STATUS,'
    );
    expect(constants).toContain('${inFlightCodeReviewStatusSql(PENDING_CODE_REVIEW_STATUS)}');
    expect(constants).toContain('${inFlightCodeReviewStatusSql(QUEUED_CODE_REVIEW_STATUS)}');
    expect(constants).toContain('${inFlightCodeReviewStatusSql(RUNNING_CODE_REVIEW_STATUS)}');
  });
});
