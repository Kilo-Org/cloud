/**
 * Guards the concurrent partial indexes that back environment secret pin
 * collection:
 * - `IDX_cli_sessions_v2_standalone_organization` / `IDX_cli_sessions_v2_standalone_user`
 *   on `cli_sessions_v2` for standalone-session existence checks.
 * - `IDX_cloud_agent_worktrees_live_organization` / `IDX_cloud_agent_worktrees_live_user`
 *   on `cloud_agent_worktrees` for live-workspace lookups.
 * Reads generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0516_environment_secret_pins_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const SESSION_WHERE =
  '"cli_sessions_v2"."cloud_agent_worktree_id" IS NULL AND "cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL';
const WORKSPACE_WHERE =
  '"cloud_agent_worktrees"."deletion_started_at" IS NULL AND "cloud_agent_worktrees"."deletion_completed_at" IS NULL';

const SESSION_INDEXES = [
  'IDX_cli_sessions_v2_standalone_organization',
  'IDX_cli_sessions_v2_standalone_user',
] as const;
const WORKSPACE_INDEXES = [
  'IDX_cloud_agent_worktrees_live_organization',
  'IDX_cloud_agent_worktrees_live_user',
] as const;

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

function readSnapshot(idx: number): {
  id: string;
  prevId: string;
  tables: Record<string, { indexes: Record<string, unknown> }>;
} {
  return JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        'migrations',
        'meta',
        `${idx.toString().padStart(4, '0')}_snapshot.json`
      ),
      'utf-8'
    )
  );
}

type SessionRow = {
  kilo_user_id: string;
  organization_id: string | null;
  cloud_agent_worktree_id: string | null;
  parent_session_id: string | null;
  cloud_agent_session_id: string | null;
};

type WorkspaceRow = {
  kilo_user_id: string;
  organization_id: string | null;
  deletion_started_at: string | null;
  deletion_completed_at: string | null;
};

/**
 * Deterministic structural work model. The partial index limits the standalone
 * session probe to rows that can match, and the live-workspace index excludes
 * tombstoned rows, instead of scanning the full tenant/user history.
 */
function standaloneWork(
  indexes: Map<string, DeclaredIndex>,
  rows: SessionRow[],
  owner: { kilo_user_id: string; organization_id: string | null }
): number {
  const hasIndex = [...indexes.values()].some(
    index =>
      index.concurrently === true &&
      index.where?.sql === SESSION_WHERE &&
      index.columns[0]?.name ===
        (owner.organization_id === null ? 'kilo_user_id' : 'organization_id')
  );
  const standalone = rows.filter(
    row =>
      row.kilo_user_id === owner.kilo_user_id &&
      row.organization_id === owner.organization_id &&
      row.cloud_agent_worktree_id === null &&
      row.parent_session_id === null &&
      row.cloud_agent_session_id !== null
  );
  return hasIndex ? standalone.length + 1 : rows.length + standalone.length;
}

function liveWorkspaceWork(
  indexes: Map<string, DeclaredIndex>,
  rows: WorkspaceRow[],
  owner: { kilo_user_id: string; organization_id: string | null }
): number {
  const hasIndex = [...indexes.values()].some(
    index =>
      index.concurrently === true &&
      index.where?.sql === WORKSPACE_WHERE &&
      index.columns[0]?.name ===
        (owner.organization_id === null ? 'kilo_user_id' : 'organization_id')
  );
  const live = rows.filter(
    row =>
      row.kilo_user_id === owner.kilo_user_id &&
      row.organization_id === owner.organization_id &&
      row.deletion_started_at === null &&
      row.deletion_completed_at === null
  );
  return hasIndex ? live.length + 1 : rows.length + live.length;
}

describe('environment secret pin partial indexes migration', () => {
  it('declares the concurrent partial indexes on cli_sessions_v2 and cloud_agent_worktrees', () => {
    const sessionIndexes = indexDefinitions(schema.cli_sessions_v2);
    expect(sessionIndexes.get('IDX_cli_sessions_v2_standalone_organization')).toEqual({
      columns: [{ name: 'organization_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: { sql: SESSION_WHERE, params: [] },
    });
    expect(sessionIndexes.get('IDX_cli_sessions_v2_standalone_user')).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'organization_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: SESSION_WHERE, params: [] },
    });

    const workspaceIndexes = indexDefinitions(schema.cloud_agent_worktrees);
    expect(workspaceIndexes.get('IDX_cloud_agent_worktrees_live_organization')).toEqual({
      columns: [{ name: 'organization_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: { sql: WORKSPACE_WHERE, params: [] },
    });
    expect(workspaceIndexes.get('IDX_cloud_agent_worktrees_live_user')).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'organization_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: WORKSPACE_WHERE, params: [] },
    });
  });

  it('keeps existing indexes and table keys unchanged', () => {
    expect([...indexDefinitions(schema.cli_sessions_v2).keys()]).toEqual([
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
      'IDX_cli_sessions_v2_live_roster_active',
      ...SESSION_INDEXES,
      'IDX_cli_sessions_v2_user_cloud_agent_created',
      'IDX_cli_sessions_v2_user_cloud_agent_live_recency',
      'IDX_cli_sessions_v2_user_cloud_agent_scope_unlinked',
      'IDX_cli_sessions_v2_user_org_cloud_agent_repo_usage',
      'IDX_cli_sessions_v2_worktree_org_verified_pr_updated',
    ]);
    expect([...indexDefinitions(schema.cloud_agent_worktrees).keys()]).toEqual([
      'IDX_cloud_agent_worktrees_owner_scope',
      ...WORKSPACE_INDEXES,
      'IDX_cloud_agent_worktrees_deletion_in_flight',
      'IDX_cloud_agent_worktrees_active_owner_created',
      'IDX_cloud_agent_worktrees_session_manifest_gin',
      'IDX_cloud_agent_worktrees_folder_id',
      'IDX_cloud_agent_worktrees_parent_worktree_id',
      'IDX_cloud_agent_worktrees_git_url_branch',
      'IDX_cloud_agent_worktrees_org_git_url_branch_live',
      'IDX_cloud_agent_worktrees_user_git_url_branch_live',
    ]);
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(516);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0515_restrict_web_browser_supabase_roles');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(
      currentSnapshot.tables['public.cli_sessions_v2']?.indexes[
        'IDX_cli_sessions_v2_standalone_organization'
      ]
    ).toEqual({
      name: 'IDX_cli_sessions_v2_standalone_organization',
      columns: [{ expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where: SESSION_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(
      currentSnapshot.tables['public.cloud_agent_worktrees']?.indexes[
        'IDX_cloud_agent_worktrees_live_organization'
      ]
    ).toEqual({
      name: 'IDX_cloud_agent_worktrees_live_organization',
      columns: [{ expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where: WORKSPACE_WHERE,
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_worktrees_live_organization";',
      'CREATE INDEX CONCURRENTLY "IDX_cloud_agent_worktrees_live_organization" ON "cloud_agent_worktrees" USING btree ("organization_id") WHERE "cloud_agent_worktrees"."deletion_started_at" IS NULL AND "cloud_agent_worktrees"."deletion_completed_at" IS NULL;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_worktrees_live_user";',
      'CREATE INDEX CONCURRENTLY "IDX_cloud_agent_worktrees_live_user" ON "cloud_agent_worktrees" USING btree ("kilo_user_id","organization_id") WHERE "cloud_agent_worktrees"."deletion_started_at" IS NULL AND "cloud_agent_worktrees"."deletion_completed_at" IS NULL;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_v2_standalone_organization";',
      'CREATE INDEX CONCURRENTLY "IDX_cli_sessions_v2_standalone_organization" ON "cli_sessions_v2" USING btree ("organization_id") WHERE "cli_sessions_v2"."cloud_agent_worktree_id" IS NULL AND "cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_v2_standalone_user";',
      'CREATE INDEX CONCURRENTLY "IDX_cli_sessions_v2_standalone_user" ON "cli_sessions_v2" USING btree ("kilo_user_id","organization_id") WHERE "cli_sessions_v2"."cloud_agent_worktree_id" IS NULL AND "cli_sessions_v2"."parent_session_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_id" IS NOT NULL;',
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

  it('reduces structural standalone-session and live-workspace scan work', () => {
    const sessionRows: SessionRow[] = [];
    for (let session = 0; session < 10000; session++) {
      // Same owner, but every historical row has a worktree so the partial
      // standalone predicate excludes it from the index.
      sessionRows.push({
        kilo_user_id: 'user-a',
        organization_id: null,
        cloud_agent_worktree_id: 'wt',
        parent_session_id: null,
        cloud_agent_session_id: 'cas',
      });
    }
    sessionRows.push({
      kilo_user_id: 'user-a',
      organization_id: null,
      cloud_agent_worktree_id: null,
      parent_session_id: null,
      cloud_agent_session_id: 'cas',
    });
    const workspaceRows: WorkspaceRow[] = [];
    for (let workspace = 0; workspace < 10000; workspace++) {
      // Same owner, but every historical row is tombstoned so the partial
      // live-workspace predicate excludes it from the index.
      workspaceRows.push({
        kilo_user_id: 'user-a',
        organization_id: null,
        deletion_started_at: '2026-01-01',
        deletion_completed_at: '2026-01-02',
      });
    }
    workspaceRows.push({
      kilo_user_id: 'user-a',
      organization_id: null,
      deletion_started_at: null,
      deletion_completed_at: null,
    });

    const personal = { kilo_user_id: 'user-a', organization_id: null };
    const sessionIndexes = indexDefinitions(schema.cli_sessions_v2);
    const workspaceIndexes = indexDefinitions(schema.cloud_agent_worktrees);

    expect(standaloneWork(sessionIndexes, sessionRows, personal)).toBeLessThan(
      standaloneWork(new Map(), sessionRows, personal) / 1000
    );
    expect(liveWorkspaceWork(workspaceIndexes, workspaceRows, personal)).toBeLessThan(
      liveWorkspaceWork(new Map(), workspaceRows, personal) / 1000
    );

    const organization = { kilo_user_id: 'user-b', organization_id: 'org-1' };
    const organizationSessions = sessionRows.map(row => ({
      ...row,
      organization_id: 'org-1',
      kilo_user_id: 'user-b',
    }));
    const organizationWorkspaces = workspaceRows.map(row => ({
      ...row,
      organization_id: 'org-1',
      kilo_user_id: 'user-b',
    }));
    expect(standaloneWork(sessionIndexes, organizationSessions, organization)).toBeLessThan(
      standaloneWork(new Map(), organizationSessions, organization) / 1000
    );
    expect(liveWorkspaceWork(workspaceIndexes, organizationWorkspaces, organization)).toBeLessThan(
      liveWorkspaceWork(new Map(), organizationWorkspaces, organization) / 1000
    );
  });
});
