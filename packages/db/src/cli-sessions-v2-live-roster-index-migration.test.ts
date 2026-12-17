/**
 * Guards the concurrent partial live-roster index on cli_sessions_v2.
 * Like `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0500_cli_sessions_v2_live_roster_active_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cli_sessions_v2_live_roster_active';

type WhereQuery = { sql: string; params: unknown[] };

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
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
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
    path.resolve(__dirname, '../../../services/session-ingest/src/services/live-roster.ts'),
    'utf-8'
  );
}

function functionBody(source: string, name: string): string {
  const start = Math.max(
    source.indexOf(`export async function ${name}`),
    source.indexOf(`function ${name}(`)
  );
  if (start === -1) throw new Error(`missing ${name}`);
  const rest = source.slice(start + 1);
  const next = rest.search(/\n(?=(?:export )?(?:async )?function |export const )/);
  return source.slice(start, next === -1 ? undefined : start + 1 + next);
}

/**
 * Deterministic model of a user's cli_sessions_v2 rows: the partial index holds
 * only currently claimed rows, so a matching query visits claimed rows while an
 * unindexed scan fetches every historical session for the user and tenant.
 * Each fetched row also costs an index tuple plus a heap tuple lookup.
 */
function rosterScanWork(
  indexed: boolean,
  historicalSessions: number,
  claimedSessions: number,
  clearedClaims: number
): number {
  const visited = indexed ? claimedSessions : historicalSessions + claimedSessions;
  const updated = indexed ? clearedClaims : historicalSessions + clearedClaims;
  return visited + updated + (visited + updated) * 2;
}

describe('cli_sessions_v2 live roster active index', () => {
  it('declares the partial live-roster index as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);

    const liveRoster = indexes.get(INDEX_NAME);
    expect(liveRoster?.columns).toEqual([
      'kilo_user_id',
      'organization_id',
      'live_roster_lease_expires_at',
    ]);
    expect(liveRoster?.unique).toBe(false);
    expect(liveRoster?.concurrently).toBe(true);
    expect(liveRoster?.where).toEqual({
      sql: `"cli_sessions_v2"."live_roster_claim_incarnation" is not null`,
      params: [],
    });
  });

  it('keeps the existing cli_sessions_v2 indexes unchanged', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);

    expect(indexes.get('IDX_cli_sessions_v2_profile_id')).toEqual({
      columns: ['profile_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get('UQ_cli_sessions_v2_public_id')).toEqual({
      columns: ['public_id'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: `"cli_sessions_v2"."public_id" is not null`,
        params: [],
      },
    });
    expect(indexes.get('UQ_cli_sessions_v2_cloud_agent_session_id')).toEqual({
      columns: ['cloud_agent_session_id'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: `"cli_sessions_v2"."cloud_agent_session_id" is not null`,
        params: [],
      },
    });
    expect(indexes.get('IDX_cli_sessions_v2_organization_id')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_cli_sessions_v2_user_updated')).toEqual({
      columns: ['kilo_user_id', 'updated_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_cli_sessions_v2_git_url_pr_number')).toEqual({
      columns: ['git_url', 'pr_number'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(500);
    expect(entry.when).toBeGreaterThan(previous.when);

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
      tables: Record<string, { indexes: Record<string, { where?: string }> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const liveRosterIndex = currentSnapshot.tables['public.cli_sessions_v2']?.indexes[INDEX_NAME];
    expect(liveRosterIndex).toBeDefined();
    expect(liveRosterIndex?.where).toBe(
      `"cli_sessions_v2"."live_roster_claim_incarnation" is not null`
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

  it('breaks out a retry-safe concurrent index build with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_sessions_v2" USING btree ("kilo_user_id","organization_id","live_roster_lease_expires_at") WHERE "cli_sessions_v2"."live_roster_claim_incarnation" is not null;`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('aligns live-roster reads and claim invalidation with the partial index', () => {
    const source = readLiveRosterSource();
    const exactTenant = functionBody(source, 'exactTenant');
    expect(exactTenant).toContain('isNull(cli_sessions_v2.organization_id)');
    expect(exactTenant).toContain('eq(cli_sessions_v2.organization_id, organizationId)');

    const liveClaim = source.slice(
      source.indexOf('function liveClaim'),
      source.indexOf('export async function readInterruptFence')
    );
    expect(liveClaim).toContain('eq(cli_sessions_v2.kilo_user_id, params.kiloUserId)');
    expect(liveClaim).toContain('exactTenant(params.organizationId)');
    expect(liveClaim).toContain(
      'sql`${cli_sessions_v2.live_roster_claim_incarnation} is not null`'
    );
    expect(liveClaim).toContain('gt(cli_sessions_v2.live_roster_lease_expires_at, sql`now()`)');

    const readLiveRoster = functionBody(source, 'readLiveRoster');
    expect(readLiveRoster).toContain('.where(liveClaim(params))');

    const clearClaims = functionBody(source, 'clearLiveRosterOrganizationClaims');
    expect(clearClaims).toContain('eq(cli_sessions_v2.kilo_user_id, params.kiloUserId)');
    expect(clearClaims).toContain('eq(cli_sessions_v2.organization_id, params.organizationId)');
    expect(clearClaims).toContain('organizations.parent_organization_id');
    expect(clearClaims).toContain(
      'sql`${cli_sessions_v2.live_roster_claim_incarnation} is not null`'
    );
  });

  it('bounds roster scan work to claimed rows', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    const liveRoster = indexes.get(INDEX_NAME);
    const indexed =
      liveRoster?.concurrently === true &&
      liveRoster.columns.length === 3 &&
      liveRoster.columns[0] === 'kilo_user_id' &&
      liveRoster.columns[1] === 'organization_id' &&
      liveRoster.columns[2] === 'live_roster_lease_expires_at' &&
      liveRoster.where?.sql === `"cli_sessions_v2"."live_roster_claim_incarnation" is not null`;

    const historicalSessions = 50_000;
    const claimedSessions = 20;
    const clearedClaims = 10;

    const indexedWork = rosterScanWork(true, historicalSessions, claimedSessions, clearedClaims);
    const unindexedWork = rosterScanWork(false, historicalSessions, claimedSessions, clearedClaims);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(90);
    expect(indexedWork).toBeLessThan(unindexedWork / 1000);

    const actualWork = rosterScanWork(indexed, historicalSessions, claimedSessions, clearedClaims);
    expect(actualWork).toBe(indexedWork);
  });
});
