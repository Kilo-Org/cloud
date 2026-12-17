/**
 * Guards the concurrent partial index that supports live-roster claims on
 * `cli_sessions_v2`. Like `migration-journal.test.ts` this reads generated files
 * and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const INDEX_NAME = 'IDX_cli_sessions_v2_live_roster_claims';
const MIGRATION_TAG = '0485_cli_sessions_v2_live_roster_claims_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PREDICATE_SQL = '"cli_sessions_v2"."live_roster_claim_incarnation" is not null';

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions() {
  const config = getTableConfig(schema.cli_sessions_v2);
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

function readLiveRosterSource(): string {
  return fs.readFileSync(
    path.join(__dirname, '../../../services/session-ingest/src/services/live-roster.ts'),
    'utf-8'
  );
}

describe('cli_sessions_v2 live roster claims index', () => {
  it('declares the partial index concurrently in the schema', () => {
    const liveRoster = indexDefinitions().get(INDEX_NAME);

    expect(liveRoster?.columns).toEqual([
      'kilo_user_id',
      'organization_id',
      'live_roster_lease_expires_at',
    ]);
    expect(liveRoster?.unique).toBe(false);
    expect(liveRoster?.concurrently).toBe(true);
    expect(liveRoster?.where?.params).toEqual([]);
    expect(liveRoster?.where?.sql).toBe(PREDICATE_SQL);
  });

  it('keeps the existing cli_sessions_v2 indexes unchanged', () => {
    const indexes = indexDefinitions();

    expect(indexes.get('IDX_cli_sessions_v2_user_updated')?.columns).toEqual([
      'kilo_user_id',
      'updated_at',
    ]);
    expect(indexes.get('IDX_cli_sessions_v2_briefing_activity')?.columns).toEqual([
      'kilo_user_id',
      'organization_id',
      'last_activity_at',
      'session_id',
    ]);
    expect(indexes.get('IDX_cli_sessions_v2_git_url_pr_number')?.columns).toEqual([
      'git_url',
      'pr_number',
    ]);
    expect(indexes.get('IDX_cli_sessions_v2_user_worktree_updated')?.where?.sql).toBe(
      '"cli_sessions_v2"."cloud_agent_worktree_id" is not null'
    );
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

  it('breaks out a retry-safe concurrent build with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_sessions_v2" USING btree ("kilo_user_id","organization_id","live_roster_lease_expires_at") WHERE ${PREDICATE_SQL};`,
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
    expect(sql).not.toContain('IF NOT EXISTS "IDX_');
  });

  it('matches the partial index predicate to the live-roster query predicates', () => {
    const source = readLiveRosterSource();
    expect(source).toContain('live_roster_claim_incarnation} is not null');
    expect(source).toContain('eq(cli_sessions_v2.kilo_user_id, params.kiloUserId)');
  });
});
