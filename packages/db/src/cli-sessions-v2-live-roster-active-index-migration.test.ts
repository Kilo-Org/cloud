/**
 * Guards the concurrent partial index for live-roster reads and organization
 * claim invalidation on cli_sessions_v2:
 * `IDX_cli_sessions_v2_live_roster_active` on
 * `cli_sessions_v2 (kilo_user_id, organization_id, live_roster_lease_expires_at)`
 * `WHERE "cli_sessions_v2"."live_roster_claim_incarnation" is not null`.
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

const MIGRATION_TAG = '0509_cli_sessions_v2_live_roster_active_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cli_sessions_v2_live_roster_active';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries: [string, DeclaredIndex][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) throw new Error('index is missing a name');
    const where = index.config.where;
    entries.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const columnName = (column as { name?: unknown }).name;
          const indexConfig = (column as { indexConfig?: { order?: string; nulls?: string } })
            .indexConfig;
          return {
            name:
              typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql,
            order: indexConfig?.order ?? 'asc',
            nulls: indexConfig?.nulls ?? 'last',
          };
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: where ? dialect.sqlToQuery(where) : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type SessionRow = {
  kilo_user_id: string;
  organization_id: string | null;
  live_roster_claim_incarnation: string | null;
  live_roster_lease_expires_at: number | null;
};

/**
 * Deterministic structural work model. With the concurrent partial index on
 * claimed rows, both live-roster reads and claim invalidation probe only the
 * user's claimed rows; without it they scan the user's full session history
 * and heap-filter unclaimed/expired rows.
 */
function rosterWork(
  indexes: Map<string, DeclaredIndex>,
  rows: SessionRow[],
  kiloUserId: string,
  organizationId: string | null,
  now: number
): { readWork: number; clearWork: number; total: number } {
  const partialIndex = [...indexes.values()].find(
    index =>
      index.concurrently === true &&
      index.where?.sql === `"cli_sessions_v2"."live_roster_claim_incarnation" is not null` &&
      index.columns[0]?.name === 'kilo_user_id' &&
      index.columns[1]?.name === 'organization_id' &&
      index.columns[2]?.name === 'live_roster_lease_expires_at'
  );
  const userRows = rows.filter(row => row.kilo_user_id === kiloUserId);
  const claimedRows = userRows.filter(row => row.live_roster_claim_incarnation !== null);
  const tenantRows = claimedRows.filter(row =>
    organizationId === null ? row.organization_id === null : row.organization_id === organizationId
  );
  const liveRows = tenantRows.filter(
    row => row.live_roster_lease_expires_at !== null && row.live_roster_lease_expires_at > now
  );

  if (partialIndex) {
    return {
      readWork: liveRows.length + 1,
      clearWork: tenantRows.length + 1,
      total: liveRows.length + tenantRows.length + 2,
    };
  }
  return {
    readWork: userRows.length + tenantRows.length + liveRows.length,
    clearWork: userRows.length + tenantRows.length,
    total: userRows.length * 2 + tenantRows.length * 2 + liveRows.length,
  };
}

describe('cli_sessions_v2 live roster active index', () => {
  it('declares the concurrent partial index on active roster claims', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'live_roster_lease_expires_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"cli_sessions_v2"."live_roster_claim_incarnation" is not null`,
        params: [],
      },
    });
  });

  it('keeps existing cli_sessions_v2 indexes, primary key, and foreign keys unchanged', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    expect([...indexes.keys()]).toEqual([
      'IDX_cli_sessions_v2_parent_session_id_kilo_user_id',
      'IDX_cli_sessions_v2_profile_id',
      'IDX_cli_sessions_v2_profile_activity',
      'UQ_cli_sessions_v2_public_id',
      'UQ_cli_sessions_v2_cloud_agent_session_id',
      'IDX_cli_sessions_v2_organization_id',
      'IDX_cli_sessions_v2_org_cloud_agent',
      'IDX_cli_sessions_v2_user_updated',
      'IDX_cli_sessions_v2_user_session',
      'IDX_cli_sessions_v2_user_activity',
      'IDX_cli_sessions_v2_briefing_activity',
      'IDX_cli_sessions_v2_user_created',
      'IDX_cli_sessions_v2_user_worktree_updated',
      'IDX_cli_sessions_v2_org_worktree_updated',
      'IDX_cli_sessions_v2_workspace_activity',
      'IDX_cli_sessions_v2_workspace_active',
      'cli_sessions_v2_git_url_branch_idx',
      'IDX_cli_sessions_v2_git_url_pr_number',
      INDEX_NAME,
      'IDX_cli_sessions_v2_standalone_organization',
      'IDX_cli_sessions_v2_standalone_user',
      'IDX_cli_sessions_v2_user_cloud_agent_created',
      'IDX_cli_sessions_v2_user_cloud_agent_live_recency',
      'IDX_cli_sessions_v2_user_cloud_agent_scope_unlinked',
      'IDX_cli_sessions_v2_user_org_cloud_agent_repo_usage',
      'IDX_cli_sessions_v2_worktree_org_verified_pr_updated',
    ]);
    expect(indexes.get('IDX_cli_sessions_v2_profile_id')).toEqual({
      columns: [{ name: 'profile_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get('IDX_cli_sessions_v2_workspace_active')?.where?.sql).toBe(
      `"cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."status" IN ('question', 'permission', 'busy', 'retry')`
    );

    const tableConfig = getTableConfig(schema.cli_sessions_v2);
    expect(tableConfig.columns.map(column => column.name)).toContain(
      'live_roster_claim_incarnation'
    );
    expect(tableConfig.primaryKeys.map(key => key.columns.map(column => column.name))).toEqual([
      ['session_id', 'kilo_user_id'],
    ]);
    expect(tableConfig.foreignKeys.map(key => key.getName()).sort()).toEqual([
      'cli_sessions_v2_kilo_user_id_kilocode_users_id_fk',
      'cli_sessions_v2_organization_id_organizations_id_fk',
      'cli_sessions_v2_parent_session_id_kilo_user_id_fk',
      'cli_sessions_v2_profile_id_agent_environment_profiles_id_fk',
    ]);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(509);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0508_usage_hourly_repairs');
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
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.cli_sessions_v2']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: 'live_roster_lease_expires_at',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where: `"cli_sessions_v2"."live_roster_claim_incarnation" is not null`,
      concurrently: true,
      method: 'btree',
      with: {},
    });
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('matches the production live-roster queries that use this index', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const source = fs.readFileSync(
      path.join(root, 'services/session-ingest/src/services/live-roster.ts'),
      'utf-8'
    );
    expect(source).toContain('sql`${cli_sessions_v2.live_roster_claim_incarnation} is not null`');
    expect(source).toContain('gt(cli_sessions_v2.live_roster_lease_expires_at, sql`now()`)');
    expect(source).toContain('eq(cli_sessions_v2.kilo_user_id, params.kiloUserId)');
    expect(source).toContain('eq(cli_sessions_v2.organization_id, params.organizationId)');
    expect(source).toContain('isNull(cli_sessions_v2.organization_id)');
  });

  it('reduces structural live-roster work by excluding unclaimed session history', () => {
    const rows: SessionRow[] = [];
    for (let session = 0; session < 10000; session++) {
      rows.push({
        kilo_user_id: 'user-a',
        organization_id: session % 2 === 0 ? null : 'org-1',
        live_roster_claim_incarnation: null,
        live_roster_lease_expires_at: null,
      });
    }
    for (let session = 0; session < 5; session++) {
      rows.push({
        kilo_user_id: 'user-a',
        organization_id: null,
        live_roster_claim_incarnation: `conn-${session}`,
        live_roster_lease_expires_at: 2000,
      });
    }
    rows.push({
      kilo_user_id: 'user-a',
      organization_id: null,
      live_roster_claim_incarnation: 'expired',
      live_roster_lease_expires_at: 500,
    });

    const indexes = indexDefinitions(schema.cli_sessions_v2);
    const indexed = rosterWork(indexes, rows, 'user-a', null, 1000);
    const unindexed = rosterWork(new Map(), rows, 'user-a', null, 1000);

    expect(indexes.get(INDEX_NAME)?.concurrently).toBe(true);
    expect(indexed.readWork).toBe(6);
    expect(indexed.clearWork).toBe(7);
    expect(indexed.total).toBe(13);
    expect(indexed.total).toBeLessThan(unindexed.total / 1000);
    expect(unindexed.readWork).toBe(rows.length + 6 + 5);
  });
});
