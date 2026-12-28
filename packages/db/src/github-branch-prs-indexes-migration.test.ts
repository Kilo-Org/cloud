/**
 * Guards the concurrent partial indexes added to `github_branch_pull_requests`:
 * webhook lookups by `(git_url, pr_head_sha)` and tenant-scoped claims of
 * pending review decisions. Like `migration-journal.test.ts` this reads the
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0484_github_branch_prs_webhook_and_pending_review_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions() {
  const config = getTableConfig(schema.github_branch_pull_requests);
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

describe('github_branch_pull_requests webhook and pending review indexes', () => {
  it('declares all three partial indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions();

    const headSha = indexes.get('IDX_github_branch_prs_url_head_sha');
    expect(headSha?.columns).toEqual(['git_url', 'pr_head_sha']);
    expect(headSha?.unique).toBe(false);
    expect(headSha?.concurrently).toBe(true);
    expect(headSha?.where?.params).toEqual([]);
    expect(headSha?.where?.sql).toBe(
      '"github_branch_pull_requests"."pr_number" IS NOT NULL AND "github_branch_pull_requests"."pr_head_sha" IS NOT NULL'
    );

    const pendingOrg = indexes.get('IDX_github_branch_prs_pending_review_org');
    expect(pendingOrg?.columns).toEqual([
      'owned_by_organization_id',
      'review_decision_fetching_at',
    ]);
    expect(pendingOrg?.unique).toBe(false);
    expect(pendingOrg?.concurrently).toBe(true);
    expect(pendingOrg?.where?.params).toEqual([]);
    expect(pendingOrg?.where?.sql).toBe(
      '"github_branch_pull_requests"."review_decision_pending" = true AND "github_branch_pull_requests"."owned_by_organization_id" IS NOT NULL'
    );

    const pendingUser = indexes.get('IDX_github_branch_prs_pending_review_user');
    expect(pendingUser?.columns).toEqual(['owned_by_user_id', 'review_decision_fetching_at']);
    expect(pendingUser?.unique).toBe(false);
    expect(pendingUser?.concurrently).toBe(true);
    expect(pendingUser?.where?.params).toEqual([]);
    expect(pendingUser?.where?.sql).toBe(
      '"github_branch_pull_requests"."review_decision_pending" = true AND "github_branch_pull_requests"."owned_by_user_id" IS NOT NULL'
    );
  });

  it('keeps the existing indexes and check constraints unchanged', () => {
    const indexes = indexDefinitions();
    expect(indexes.get('UQ_github_branch_prs_repo_pr_org')?.columns).toEqual([
      'git_url',
      'pr_number',
      'owned_by_organization_id',
    ]);
    expect(indexes.get('UQ_github_branch_prs_repo_pr_user')?.columns).toEqual([
      'git_url',
      'pr_number',
      'owned_by_user_id',
    ]);
    expect(indexes.get('IDX_github_branch_prs_url_pr_number')?.columns).toEqual([
      'git_url',
      'pr_number',
    ]);
    expect(indexes.get('IDX_github_branch_prs_url_branch')?.columns).toEqual([
      'git_url',
      'git_branch',
    ]);

    const checks = getTableConfig(schema.github_branch_pull_requests).checks.map(
      check => check.name
    );
    expect(checks).toEqual([
      'github_branch_pull_requests_owner_check',
      'github_branch_pull_requests_review_decision_check',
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

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_github_branch_prs_url_head_sha";',
      'CREATE INDEX CONCURRENTLY "IDX_github_branch_prs_url_head_sha" ON "github_branch_pull_requests" USING btree ("git_url","pr_head_sha") WHERE "github_branch_pull_requests"."pr_number" IS NOT NULL AND "github_branch_pull_requests"."pr_head_sha" IS NOT NULL;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_github_branch_prs_pending_review_org";',
      'CREATE INDEX CONCURRENTLY "IDX_github_branch_prs_pending_review_org" ON "github_branch_pull_requests" USING btree ("owned_by_organization_id","review_decision_fetching_at") WHERE "github_branch_pull_requests"."review_decision_pending" = true AND "github_branch_pull_requests"."owned_by_organization_id" IS NOT NULL;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_github_branch_prs_pending_review_user";',
      'CREATE INDEX CONCURRENTLY "IDX_github_branch_prs_pending_review_user" ON "github_branch_pull_requests" USING btree ("owned_by_user_id","review_decision_fetching_at") WHERE "github_branch_pull_requests"."review_decision_pending" = true AND "github_branch_pull_requests"."owned_by_user_id" IS NOT NULL;',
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
  });

  it('matches the partial index predicates to the production query predicates', () => {
    const webhook = readWebSource('integrations/platforms/github/pr-observations-webhook.ts');
    expect(webhook).toContain('eq(github_branch_pull_requests.git_url, gitUrl)');
    expect(webhook).toContain('isNotNull(github_branch_pull_requests.pr_number)');
    expect(webhook).toContain('eq(github_branch_pull_requests.pr_head_sha, event.sha)');

    const claim = readWebSource('integrations/platforms/github/batch-review-decisions.ts');
    expect(claim).toContain('eq(github_branch_pull_requests.review_decision_pending, true)');
    expect(claim).toContain(
      'eq(github_branch_pull_requests.owned_by_organization_id, owner.organizationId)'
    );
    expect(claim).toContain('eq(github_branch_pull_requests.owned_by_user_id, owner.userId)');
  });
});
