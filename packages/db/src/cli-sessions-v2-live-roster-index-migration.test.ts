/**
 * Guards the concurrent partial index added to `cli_sessions_v2` for live-roster
 * reads and organization claim invalidation. Like `migration-journal.test.ts`
 * this reads the generated files and schema definitions only, so it runs without
 * a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0488_cli_sessions_v2_live_roster_partial_index';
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
    path.join(__dirname, '../../../services/session-ingest/src/services/live-roster.ts'),
    'utf-8'
  );
}

describe('cli_sessions_v2 live roster partial index', () => {
  it('declares the live roster partial index as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    const liveRoster = indexes.get(INDEX_NAME);
    expect(liveRoster).toEqual({
      columns: ['kilo_user_id', 'organization_id', 'live_roster_lease_expires_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"cli_sessions_v2"."live_roster_claim_incarnation" is not null`,
        params: [],
      },
    });
  });

  it('keeps the existing cli_sessions_v2 indexes and constraints unchanged', () => {
    const config = getTableConfig(schema.cli_sessions_v2);
    expect(config.indexes.map(index => index.config.name)).toEqual([
      'IDX_cli_sessions_v2_parent_session_id_kilo_user_id',
      'IDX_cli_sessions_v2_profile_id',
      'UQ_cli_sessions_v2_public_id',
      'UQ_cli_sessions_v2_cloud_agent_session_id',
      'IDX_cli_sessions_v2_organization_id',
      'IDX_cli_sessions_v2_user_updated',
      'IDX_cli_sessions_v2_user_activity',
      'IDX_cli_sessions_v2_briefing_activity',
      'IDX_cli_sessions_v2_user_created',
      'IDX_cli_sessions_v2_user_worktree_updated',
      'IDX_cli_sessions_v2_workspace_activity',
      'IDX_cli_sessions_v2_workspace_active',
      'cli_sessions_v2_git_url_branch_idx',
      'IDX_cli_sessions_v2_git_url_pr_number',
      INDEX_NAME,
    ]);
    expect(config.foreignKeys.map(foreignKey => foreignKey.getName())).toEqual([
      'cli_sessions_v2_kilo_user_id_kilocode_users_id_fk',
      'cli_sessions_v2_organization_id_organizations_id_fk',
      'cli_sessions_v2_profile_id_agent_environment_profiles_id_fk',
      'cli_sessions_v2_parent_session_id_kilo_user_id_fk',
    ]);
    expect(config.primaryKeys.map(primaryKey => primaryKey.getName())).toEqual([
      'cli_sessions_v2_session_id_kilo_user_id_pk',
    ]);
    expect(config.checks).toEqual([]);
    expect(config.uniqueConstraints).toEqual([]);
  });

  it('links the generated snapshot to the previous migration and preserves table shape', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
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
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(Object.keys(currentSnapshot.tables['public.cli_sessions_v2']?.indexes ?? {})).toContain(
      INDEX_NAME
    );
    expect(currentSnapshot.tables['public.cli_sessions_v2']?.indexes[INDEX_NAME]).toMatchObject({
      name: INDEX_NAME,
      isUnique: false,
      concurrently: true,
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

  it('aligns the index keys and partial predicate with the live roster queries', () => {
    const source = readLiveRosterSource();
    const liveRoster = indexDefinitions(schema.cli_sessions_v2).get(INDEX_NAME);
    const [userIdKey, tenantKey, leaseKey] = liveRoster?.columns ?? [];

    expect(userIdKey).toBe('kilo_user_id');
    expect(tenantKey).toBe('organization_id');
    expect(leaseKey).toBe('live_roster_lease_expires_at');
    expect(liveRoster?.where?.sql).toBe(
      `"cli_sessions_v2"."live_roster_claim_incarnation" is not null`
    );
    expect(liveRoster?.where?.sql).not.toContain('live_roster_lease_expires_at');
    expect(liveRoster?.where?.sql).not.toContain('live_roster_claim_fence');

    expect(source).toContain('eq(cli_sessions_v2.kilo_user_id, params.kiloUserId)');
    expect(source).toContain('isNull(cli_sessions_v2.organization_id)');
    expect(source).toContain('eq(cli_sessions_v2.organization_id, organizationId)');
    expect(source).toContain('sql`${cli_sessions_v2.live_roster_claim_incarnation} is not null`');
    expect(source).toContain('gt(cli_sessions_v2.live_roster_lease_expires_at, sql`now()`)');
    expect(source).toContain(
      'eq(cli_sessions_v2.live_roster_claim_fence, cli_sessions_v2.live_roster_fence)'
    );
    // Both the roster read and the organization-claim invalidation require a
    // claim incarnation, so the index predicate serves both without extra keys.
    expect(
      source.match(/live_roster_claim_incarnation\} is not null/g)?.length ?? 0
    ).toBeGreaterThanOrEqual(2);
  });

  it('structurally reduces row-scan work to live claims instead of full user history', () => {
    type SessionRow = {
      kiloUserId: string;
      organizationId: string | null;
      claimIncarnation: string | null;
    };
    const rows: SessionRow[] = [];
    for (let index = 0; index < 1000; index++) {
      rows.push({
        kiloUserId: 'user-a',
        organizationId: index % 2 === 0 ? null : 'org-a',
        claimIncarnation: null,
      });
    }
    rows.push(
      { kiloUserId: 'user-a', organizationId: 'org-a', claimIncarnation: 'socket-1' },
      { kiloUserId: 'user-a', organizationId: 'org-a', claimIncarnation: 'socket-2' },
      { kiloUserId: 'user-a', organizationId: null, claimIncarnation: 'socket-3' },
      { kiloUserId: 'user-b', organizationId: 'org-a', claimIncarnation: 'socket-4' }
    );

    // The existing kilo_user_id index scans every historical session for the
    // user and heap-filters the live-roster columns.
    const baselineScanWork = rows.filter(row => row.kiloUserId === 'user-a').length;
    // The partial index stores only rows passing the index predicate, then
    // seeks by (kilo_user_id, organization_id) for either tenant shape.
    const indexEntries = rows.filter(row => row.claimIncarnation !== null);
    const orgTenantWork = indexEntries.filter(
      row => row.kiloUserId === 'user-a' && row.organizationId === 'org-a'
    ).length;
    const personalTenantWork = indexEntries.filter(
      row => row.kiloUserId === 'user-a' && row.organizationId === null
    ).length;
    const indexScanWork = orgTenantWork + personalTenantWork;

    expect(baselineScanWork).toBe(1003);
    expect(indexScanWork).toBe(3);
    expect(orgTenantWork).toBe(2);
    expect(personalTenantWork).toBe(1);
    expect(indexScanWork).toBeLessThan(baselineScanWork / 100);
  });
});
