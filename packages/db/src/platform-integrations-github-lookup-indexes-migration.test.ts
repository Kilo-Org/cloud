import { describe, expect, it } from '@jest/globals';
import * as schema from './schema';
import {
  getPendingSchemaDiff,
  indexDefinitions,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0605_platform_integrations_github_lookup_indexes';

describe('platform_integrations github lookup indexes', () => {
  it('declares the GitHub lookup partial indexes as concurrent in the schema', () => {
    const platformIndexes = indexDefinitions(schema.platform_integrations);
    const githubInstallationIndexes = indexDefinitions(schema.github_app_installations);

    const login = platformIndexes.get('IDX_platform_integrations_github_lower_account_login');
    expect(login?.columns).toHaveLength(2);
    expect(login?.columns[0]).toMatch(/lower.*platform_account_login/i);
    expect(login?.columns[1]).toBe('id');
    expect(login?.unique).toBe(false);
    expect(login?.concurrently).toBe(true);
    expect(login?.where).toEqual({
      sql: `"platform_integrations"."platform" = 'github' AND "platform_integrations"."platform_account_login" IS NOT NULL`,
      params: [],
    });

    const installation = platformIndexes.get('IDX_platform_integrations_github_platform_inst_id');
    expect(installation?.columns).toEqual(['platform_installation_id', 'id']);
    expect(installation?.unique).toBe(false);
    expect(installation?.concurrently).toBe(true);
    expect(installation?.where).toEqual({
      sql: `"platform_integrations"."platform" = 'github' AND "platform_integrations"."platform_installation_id" IS NOT NULL`,
      params: [],
    });

    const account = platformIndexes.get('IDX_platform_integrations_github_account_id');
    expect(account?.columns).toEqual(['platform_account_id', 'id']);
    expect(account?.unique).toBe(false);
    expect(account?.concurrently).toBe(true);
    expect(account?.where).toEqual({
      sql: `"platform_integrations"."platform" = 'github' AND "platform_integrations"."platform_account_id" IS NOT NULL`,
      params: [],
    });

    const canonicalLogin = githubInstallationIndexes.get(
      'IDX_github_app_installations_lower_account_login'
    );
    expect(canonicalLogin?.columns).toHaveLength(1);
    expect(canonicalLogin?.columns[0]).toMatch(/lower.*account_login/i);
    expect(canonicalLogin?.unique).toBe(false);
    expect(canonicalLogin?.concurrently).toBe(true);
    expect(canonicalLogin?.where).toEqual({
      sql: `"github_app_installations"."account_login" IS NOT NULL`,
      params: [],
    });

    const canonicalAccount = githubInstallationIndexes.get(
      'IDX_github_app_installations_account_id'
    );
    expect(canonicalAccount?.columns).toEqual(['account_id']);
    expect(canonicalAccount?.unique).toBe(false);
    expect(canonicalAccount?.concurrently).toBe(true);
    expect(canonicalAccount?.where).toEqual({
      sql: `"github_app_installations"."account_id" IS NOT NULL`,
      params: [],
    });
  });

  it('keeps the existing lookup-supporting indexes unchanged', () => {
    const platformIndexes = indexDefinitions(schema.platform_integrations);
    const githubInstallationIndexes = indexDefinitions(schema.github_app_installations);

    expect(platformIndexes.get('IDX_platform_integrations_platform_inst_id')).toEqual({
      columns: ['platform_installation_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(platformIndexes.get('IDX_platform_integrations_platform')).toEqual({
      columns: ['platform'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(githubInstallationIndexes.get('UQ_github_app_installations_app_installation')).toEqual({
      columns: ['github_app_type', 'installation_id'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
  });

  it('chains the journal and snapshot and has no pending schema diff', async () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toMatchObject({ idx: 605, tag: MIGRATION_TAG });
    const previous = journal.entries.find(candidate => candidate.idx === (entry?.idx ?? 0) - 1);
    expect(previous).toMatchObject({ idx: 604 });
    expect(entry?.when).toBeGreaterThan(previous?.when ?? 0);

    const snapshot = readSnapshot(605);
    expect(snapshot.id).toBe('00000000-0000-4000-8000-000000000605');
    expect(snapshot.prevId).toBe('00000000-0000-4000-8000-000000000604');

    await expect(getPendingSchemaDiff()).resolves.toEqual([]);
  });

  it('builds concurrent indexes retry-safely with no blocking DDL', () => {
    const tokens = readMigrationSql(MIGRATION_TAG)
      .split('--> statement-breakpoint')
      .map(token => token.trim());

    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_platform_integrations_github_lower_account_login";',
      `CREATE INDEX CONCURRENTLY "IDX_platform_integrations_github_lower_account_login" ON "platform_integrations" USING btree (lower("platform_account_login"),"id") WHERE "platform_integrations"."platform" = 'github' AND "platform_integrations"."platform_account_login" IS NOT NULL;`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_platform_integrations_github_platform_inst_id";',
      `CREATE INDEX CONCURRENTLY "IDX_platform_integrations_github_platform_inst_id" ON "platform_integrations" USING btree ("platform_installation_id","id") WHERE "platform_integrations"."platform" = 'github' AND "platform_integrations"."platform_installation_id" IS NOT NULL;`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_platform_integrations_github_account_id";',
      `CREATE INDEX CONCURRENTLY "IDX_platform_integrations_github_account_id" ON "platform_integrations" USING btree ("platform_account_id","id") WHERE "platform_integrations"."platform" = 'github' AND "platform_integrations"."platform_account_id" IS NOT NULL;`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_github_app_installations_lower_account_login";',
      `CREATE INDEX CONCURRENTLY "IDX_github_app_installations_lower_account_login" ON "github_app_installations" USING btree (lower("account_login")) WHERE "github_app_installations"."account_login" IS NOT NULL;`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_github_app_installations_account_id";',
      `CREATE INDEX CONCURRENTLY "IDX_github_app_installations_account_id" ON "github_app_installations" USING btree ("account_id") WHERE "github_app_installations"."account_id" IS NOT NULL;`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const sql = readMigrationSql(MIGRATION_TAG);
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
  });
});
