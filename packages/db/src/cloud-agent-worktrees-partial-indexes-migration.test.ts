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
});
