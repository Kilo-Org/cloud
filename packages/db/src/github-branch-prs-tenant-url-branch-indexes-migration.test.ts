/**
 * Guards the concurrent tenant-scoped branch indexes added to
 * `github_branch_pull_requests`, which let session PR lookups resolve a
 * workspace branch without scanning shared `(git_url, git_branch)` entries
 * across tenants. Like `migration-journal.test.ts` this reads generated files
 * and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0540_github_branch_prs_tenant_url_branch_indexes';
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

function readSessionSource(): string {
  return fs.readFileSync(
    path.join(
      __dirname,
      '../../../services/cloud-agent-next/src/session/session-auxiliary-metadata.ts'
    ),
    'utf-8'
  );
}

describe('github_branch_pull_requests tenant-scoped branch indexes', () => {
  it('declares both tenant-scoped partial indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions();

    const org = indexes.get('IDX_github_branch_prs_org_url_branch');
    expect(org?.columns).toEqual(['owned_by_organization_id', 'git_url', 'git_branch']);
    expect(org?.unique).toBe(false);
    expect(org?.concurrently).toBe(true);
    expect(org?.where?.params).toEqual([]);
    expect(org?.where?.sql).toBe(
      '"github_branch_pull_requests"."pr_number" IS NOT NULL AND "github_branch_pull_requests"."owned_by_organization_id" IS NOT NULL'
    );

    const user = indexes.get('IDX_github_branch_prs_user_url_branch');
    expect(user?.columns).toEqual(['owned_by_user_id', 'git_url', 'git_branch']);
    expect(user?.unique).toBe(false);
    expect(user?.concurrently).toBe(true);
    expect(user?.where?.params).toEqual([]);
    expect(user?.where?.sql).toBe(
      '"github_branch_pull_requests"."pr_number" IS NOT NULL AND "github_branch_pull_requests"."owned_by_user_id" IS NOT NULL'
    );
  });

  it('keeps the existing indexes and check constraints unchanged', () => {
    const indexes = indexDefinitions();
    expect(indexes.get('IDX_github_branch_prs_url_branch')?.columns).toEqual([
      'git_url',
      'git_branch',
    ]);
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_github_branch_prs_org_url_branch";',
      'CREATE INDEX CONCURRENTLY "IDX_github_branch_prs_org_url_branch" ON "github_branch_pull_requests" USING btree ("owned_by_organization_id","git_url","git_branch") WHERE "github_branch_pull_requests"."pr_number" IS NOT NULL AND "github_branch_pull_requests"."owned_by_organization_id" IS NOT NULL;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_github_branch_prs_user_url_branch";',
      'CREATE INDEX CONCURRENTLY "IDX_github_branch_prs_user_url_branch" ON "github_branch_pull_requests" USING btree ("owned_by_user_id","git_url","git_branch") WHERE "github_branch_pull_requests"."pr_number" IS NOT NULL AND "github_branch_pull_requests"."owned_by_user_id" IS NOT NULL;',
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
  });

  it('matches the tenant-specialized session query predicates', () => {
    const source = readSessionSource();
    expect(source).toContain(
      'eq(github_branch_pull_requests.owned_by_organization_id, cli_sessions_v2.organization_id)'
    );
    expect(source).toContain(
      'eq(github_branch_pull_requests.owned_by_user_id, cli_sessions_v2.kilo_user_id)'
    );
    expect(source).toContain("input.organizationId === null ? 'user' : 'organization'");
  });
});
