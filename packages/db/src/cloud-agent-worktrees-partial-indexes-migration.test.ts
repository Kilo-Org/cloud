/**
 * Guards the concurrent partial indexes that back cloud_agent_worktrees hot and
 * recurring reads:
 * - `IDX_cloud_agent_worktrees_deletion_in_flight` for the recurring in-flight
 *   deletion sweep.
 * - `IDX_cloud_agent_worktrees_active_owner_created` for owner-scoped active
 *   workspace reads ordered by creation and worktree id.
 * Reads generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0531_cloud_agent_worktrees_deletion_and_active_owner_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const DELETION_WHERE =
  '"cloud_agent_worktrees"."deletion_started_at" IS NOT NULL AND "cloud_agent_worktrees"."deletion_completed_at" IS NULL';
const ACTIVE_OWNER_WHERE = '"cloud_agent_worktrees"."deletion_completed_at" IS NULL';

const NEW_INDEXES = [
  'IDX_cloud_agent_worktrees_deletion_in_flight',
  'IDX_cloud_agent_worktrees_active_owner_created',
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

type WorktreeRow = {
  worktree_id: string;
  kilo_user_id: string;
  organization_id: string | null;
  created_at: string | null;
  deletion_started_at: string | null;
  deletion_completed_at: string | null;
};

function hasInFlightDeletionIndex(indexes: Map<string, DeclaredIndex>): boolean {
  return [...indexes.values()].some(
    index =>
      index.concurrently === true &&
      index.where?.sql === DELETION_WHERE &&
      index.columns.length === 1 &&
      index.columns[0]?.name === 'deletion_started_at'
  );
}

function hasActiveOwnerIndex(indexes: Map<string, DeclaredIndex>): boolean {
  const expected: IndexColumn[] = [
    { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
    { name: 'organization_id', order: 'asc', nulls: 'last' },
    { name: 'created_at', order: 'desc', nulls: 'first' },
    { name: 'worktree_id', order: 'desc', nulls: 'first' },
  ];
  return [...indexes.values()].some(
    index =>
      index.concurrently === true &&
      index.where?.sql === ACTIVE_OWNER_WHERE &&
      index.columns.length === expected.length &&
      expected.every(
        (column, position) =>
          index.columns[position]?.name === column.name &&
          index.columns[position]?.order === column.order &&
          index.columns[position]?.nulls === column.nulls
      )
  );
}

/**
 * Deterministic structural work model for the in-flight deletion sweep. The
 * partial index scans only rows eligible for deletion and yields them in order,
 * while the unindexed plan scans every live row and permanent tombstone and
 * sorts the matching rows.
 */
function deletionSweepWork(indexes: Map<string, DeclaredIndex>, rows: WorktreeRow[]): number {
  const inFlight = rows.filter(
    row => row.deletion_started_at !== null && row.deletion_completed_at === null
  );
  return hasInFlightDeletionIndex(indexes) ? inFlight.length + 1 : rows.length + inFlight.length;
}

/**
 * Deterministic structural work model for an owner-scoped active workspace
 * page. The partial index skips completed tombstones and returns rows in
 * (created_at DESC, worktree_id DESC) order without an explicit sort.
 */
function activeOwnerWork(
  indexes: Map<string, DeclaredIndex>,
  rows: WorktreeRow[],
  owner: { kilo_user_id: string; organization_id: string | null }
): number {
  const active = rows.filter(
    row =>
      row.kilo_user_id === owner.kilo_user_id &&
      row.organization_id === owner.organization_id &&
      row.deletion_completed_at === null
  );
  return hasActiveOwnerIndex(indexes) ? active.length + 1 : rows.length + active.length;
}

describe('cloud_agent_worktrees partial indexes migration', () => {
  it('declares the concurrent partial indexes on cloud_agent_worktrees', () => {
    const indexes = indexDefinitions(schema.cloud_agent_worktrees);
    expect(indexes.get('IDX_cloud_agent_worktrees_deletion_in_flight')).toEqual({
      columns: [{ name: 'deletion_started_at', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: { sql: DELETION_WHERE, params: [] },
    });
    expect(indexes.get('IDX_cloud_agent_worktrees_active_owner_created')).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
        { name: 'worktree_id', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: ACTIVE_OWNER_WHERE, params: [] },
    });
  });

  it('keeps existing indexes and table keys unchanged', () => {
    expect([...indexDefinitions(schema.cloud_agent_worktrees).keys()]).toEqual([
      'IDX_cloud_agent_worktrees_owner_scope',
      'IDX_cloud_agent_worktrees_live_organization',
      'IDX_cloud_agent_worktrees_live_user',
      ...NEW_INDEXES,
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
    expect(entry.idx).toBe(531);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0530_organization_invitations_pending_org_expires_role_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(
      currentSnapshot.tables['public.cloud_agent_worktrees']?.indexes[
        'IDX_cloud_agent_worktrees_deletion_in_flight'
      ]
    ).toEqual({
      name: 'IDX_cloud_agent_worktrees_deletion_in_flight',
      columns: [
        { expression: 'deletion_started_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: DELETION_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(
      currentSnapshot.tables['public.cloud_agent_worktrees']?.indexes[
        'IDX_cloud_agent_worktrees_active_owner_created'
      ]
    ).toEqual({
      name: 'IDX_cloud_agent_worktrees_active_owner_created',
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
        { expression: 'worktree_id', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      where: ACTIVE_OWNER_WHERE,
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_worktrees_deletion_in_flight";',
      'CREATE INDEX CONCURRENTLY "IDX_cloud_agent_worktrees_deletion_in_flight" ON "cloud_agent_worktrees" USING btree ("deletion_started_at") WHERE "cloud_agent_worktrees"."deletion_started_at" IS NOT NULL AND "cloud_agent_worktrees"."deletion_completed_at" IS NULL;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_worktrees_active_owner_created";',
      'CREATE INDEX CONCURRENTLY "IDX_cloud_agent_worktrees_active_owner_created" ON "cloud_agent_worktrees" USING btree ("kilo_user_id","organization_id","created_at" DESC NULLS FIRST,"worktree_id" DESC NULLS FIRST) WHERE "cloud_agent_worktrees"."deletion_completed_at" IS NULL;',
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

  it('reduces structural deletion-sweep and active-owner scan work', () => {
    const deletionRows: WorktreeRow[] = [];
    for (let index = 0; index < 10000; index++) {
      // Permanent tombstones and live workspaces dominate the table; only a
      // couple of rows are actually in flight for deletion.
      deletionRows.push({
        worktree_id: `tombstone-${index}`,
        kilo_user_id: 'user-a',
        organization_id: null,
        created_at: '2025-01-01',
        deletion_started_at: '2025-02-01',
        deletion_completed_at: '2025-02-02',
      });
      deletionRows.push({
        worktree_id: `live-${index}`,
        kilo_user_id: 'user-a',
        organization_id: null,
        created_at: '2026-01-01',
        deletion_started_at: null,
        deletion_completed_at: null,
      });
    }
    deletionRows.push({
      worktree_id: 'in-flight-a',
      kilo_user_id: 'user-a',
      organization_id: null,
      created_at: '2026-02-01',
      deletion_started_at: '2026-02-01',
      deletion_completed_at: null,
    });
    deletionRows.push({
      worktree_id: 'in-flight-b',
      kilo_user_id: 'user-a',
      organization_id: null,
      created_at: '2026-02-02',
      deletion_started_at: '2026-02-02',
      deletion_completed_at: null,
    });

    const indexes = indexDefinitions(schema.cloud_agent_worktrees);
    expect(deletionSweepWork(indexes, deletionRows)).toBeLessThan(
      deletionSweepWork(new Map(), deletionRows) / 1000
    );

    // Permanent tombstones for the same owner dominate; the owner only has one
    // active workspace to list.
    const activeRows: WorktreeRow[] = [];
    for (let index = 0; index < 10000; index++) {
      activeRows.push({
        worktree_id: `tombstone-${index}`,
        kilo_user_id: 'user-a',
        organization_id: null,
        created_at: '2025-01-01',
        deletion_started_at: '2025-02-01',
        deletion_completed_at: '2025-02-02',
      });
    }
    activeRows.push({
      worktree_id: 'active',
      kilo_user_id: 'user-a',
      organization_id: null,
      created_at: '2026-01-01',
      deletion_started_at: null,
      deletion_completed_at: null,
    });

    const personal = { kilo_user_id: 'user-a', organization_id: null };
    expect(activeOwnerWork(indexes, activeRows, personal)).toBeLessThan(
      activeOwnerWork(new Map(), activeRows, personal) / 1000
    );

    const organizationRows = activeRows.map(row => ({
      ...row,
      kilo_user_id: 'user-b',
      organization_id: 'org-1',
    }));
    const organization = { kilo_user_id: 'user-b', organization_id: 'org-1' };
    expect(activeOwnerWork(indexes, organizationRows, organization)).toBeLessThan(
      activeOwnerWork(new Map(), organizationRows, organization) / 1000
    );
  });
});
