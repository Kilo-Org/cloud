/**
 * Guards the two concurrent partial indexes on `cloud_agent_worktrees`:
 *
 * - `IDX_cloud_agent_worktrees_in_flight_deletions` on `(deletion_started_at)`
 *   `WHERE deletion_started_at IS NOT NULL AND deletion_completed_at IS NULL`
 *   serves the recurring in-flight deletion sweep without scanning live rows or
 *   completed tombstones.
 * - `IDX_cloud_agent_worktrees_owner_scope_active` on
 *   `(kilo_user_id, organization_id, created_at DESC NULLS FIRST, worktree_id DESC NULLS FIRST)`
 *   `WHERE deletion_completed_at IS NULL` serves hot owner-scope workspace reads
 *   without scanning permanently-retained tombstones or sorting.
 *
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

const MIGRATION_TAG = '0497_cloud_agent_worktrees_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const OWNER_SCOPE_INDEX = 'IDX_cloud_agent_worktrees_owner_scope';
const ACTIVE_OWNER_INDEX = 'IDX_cloud_agent_worktrees_owner_scope_active';
const IN_FLIGHT_INDEX = 'IDX_cloud_agent_worktrees_in_flight_deletions';

type IndexColumn = { name: string; order: string; nulls: string };
type ColumnIndexConfig = { order?: string; nulls?: string };
type WorktreeRow = {
  worktree_id: string;
  kilo_user_id: string;
  organization_id: string | null;
  created_at: string;
  deletion_started_at: string | null;
  deletion_completed_at: string | null;
};
type IndexShape = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean;
  where: string | null;
};

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map<string, IndexShape>(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name ?? '',
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            const indexConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
            return {
              name: typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql,
              order: indexConfig?.order ?? 'asc',
              nulls: indexConfig?.nulls ?? 'last',
            };
          }),
          unique: index.config.unique,
          concurrently: Boolean(index.config.concurrently),
          where: where ? dialect.sqlToQuery(where).sql : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

/**
 * Counts the rows a planner must inspect for the in-flight deletion sweep.
 * Only an index that starts at `deletion_started_at` and excludes live rows and
 * completed tombstones avoids scanning those rows.
 */
function planInFlightDeletionSweep(
  index: { columns: IndexColumn[]; where: string | null },
  rows: WorktreeRow[]
) {
  const matchesShape =
    index.columns[0]?.name === 'deletion_started_at' &&
    index.where?.includes('"deletion_started_at" IS NOT NULL') === true &&
    index.where?.includes('"deletion_completed_at" IS NULL') === true;
  if (!matchesShape) {
    return { scannedRows: rows.length };
  }
  return {
    scannedRows: rows.filter(
      row => row.deletion_started_at !== null && row.deletion_completed_at === null
    ).length,
  };
}

/**
 * Counts the rows a planner must inspect for a hot owner-scope workspace read
 * that filters by `(kilo_user_id, organization_id)` and orders by
 * `(created_at DESC, worktree_id DESC)`. A matching partial index only visits
 * that owner's live workspaces; an unfiltered index also visits tombstones.
 */
function planOwnerScopeRead(
  index: { columns: IndexColumn[]; where: string | null },
  rows: WorktreeRow[],
  kiloUserId: string,
  organizationId: string
) {
  const matchesFilter =
    index.columns[0]?.name === 'kilo_user_id' &&
    index.columns[1]?.name === 'organization_id' &&
    index.where?.includes('"deletion_completed_at" IS NULL') === true;
  const ownerRows = rows.filter(
    row => row.kilo_user_id === kiloUserId && row.organization_id === organizationId
  );
  const scannedRows = matchesFilter
    ? ownerRows.filter(row => row.deletion_completed_at === null).length
    : ownerRows.length;
  const matchesOrder =
    matchesFilter &&
    index.columns[2]?.name === 'created_at' &&
    index.columns[2]?.order === 'desc' &&
    index.columns[2]?.nulls === 'first' &&
    index.columns[3]?.name === 'worktree_id' &&
    index.columns[3]?.order === 'desc' &&
    index.columns[3]?.nulls === 'first';
  return { scannedRows, sorts: matchesOrder ? 0 : 1 };
}

describe('cloud_agent_worktrees partial indexes', () => {
  it('declares the concurrent partial index for in-flight deletions', () => {
    const indexes = indexDefinitions(schema.cloud_agent_worktrees);
    expect(indexes.get(IN_FLIGHT_INDEX)).toEqual({
      columns: [{ name: 'deletion_started_at', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where:
        '"cloud_agent_worktrees"."deletion_started_at" IS NOT NULL AND "cloud_agent_worktrees"."deletion_completed_at" IS NULL',
    });
  });

  it('declares the concurrent partial index for active owner-scope reads', () => {
    const indexes = indexDefinitions(schema.cloud_agent_worktrees);
    expect(indexes.get(ACTIVE_OWNER_INDEX)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
        { name: 'worktree_id', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: '"cloud_agent_worktrees"."deletion_completed_at" IS NULL',
    });
  });

  it('keeps the existing owner-scope index and constraints intact', () => {
    const indexes = indexDefinitions(schema.cloud_agent_worktrees);
    expect(indexes.get(OWNER_SCOPE_INDEX)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'organization_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: false,
      where: null,
    });

    const tableConfig = getTableConfig(schema.cloud_agent_worktrees);
    const check = tableConfig.checks.find(
      candidate => candidate.name === 'cloud_agent_worktrees_deletion_check'
    );
    expect(check).toBeDefined();
    const foreignKeyNames = tableConfig.foreignKeys.map(foreignKey => foreignKey.getName()).sort();
    expect(foreignKeyNames).toEqual([
      'cloud_agent_worktrees_folder_id_cloud_agent_workspace_folders_id_fk',
      'cloud_agent_worktrees_kilo_user_id_kilocode_users_id_fk',
      'cloud_agent_worktrees_organization_id_organizations_id_fk',
      'cloud_agent_worktrees_parent_worktree_id_cloud_agent_worktrees_worktree_id_fk',
    ]);
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(497);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0496_kilocode_users_user_numeric_id_covering_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshotPath = path.join(
      migrationsDir,
      'meta',
      `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const previousSnapshot = JSON.parse(fs.readFileSync(previousSnapshotPath, 'utf-8')) as {
      id: string;
    };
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

    const indexes = currentSnapshot.tables['public.cloud_agent_worktrees']?.indexes;
    expect(indexes?.[IN_FLIGHT_INDEX]).toEqual({
      name: IN_FLIGHT_INDEX,
      columns: [
        { expression: 'deletion_started_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where:
        '"cloud_agent_worktrees"."deletion_started_at" IS NOT NULL AND "cloud_agent_worktrees"."deletion_completed_at" IS NULL',
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(indexes?.[ACTIVE_OWNER_INDEX]).toEqual({
      name: ACTIVE_OWNER_INDEX,
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
        { expression: 'worktree_id', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      where: '"cloud_agent_worktrees"."deletion_completed_at" IS NULL',
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(indexes?.[OWNER_SCOPE_INDEX]).toBeDefined();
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${ACTIVE_OWNER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ACTIVE_OWNER_INDEX}" ON "cloud_agent_worktrees" USING btree ("kilo_user_id","organization_id","created_at" DESC NULLS FIRST,"worktree_id" DESC NULLS FIRST) WHERE "cloud_agent_worktrees"."deletion_completed_at" IS NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${IN_FLIGHT_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${IN_FLIGHT_INDEX}" ON "cloud_agent_worktrees" USING btree ("deletion_started_at") WHERE "cloud_agent_worktrees"."deletion_started_at" IS NOT NULL AND "cloud_agent_worktrees"."deletion_completed_at" IS NULL;`,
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
    expect(sql).not.toContain(`"${OWNER_SCOPE_INDEX}"`);
  });

  it('reduces sweep and owner-scope read work by skipping tombstones and live rows', () => {
    const rows: WorktreeRow[] = [];
    for (let owner = 0; owner < 5; owner++) {
      for (let index = 0; index < 40; index++) {
        const inFlight = index < 2;
        const completed = index >= 20;
        rows.push({
          worktree_id: `worktree-${owner}-${index}`,
          kilo_user_id: `user-${owner}`,
          organization_id: 'org-1',
          created_at: `2026-01-${(index % 28) + 1}`,
          deletion_started_at: inFlight || completed ? '2026-02-01T00:00:00Z' : null,
          deletion_completed_at: completed ? '2026-02-02T00:00:00Z' : null,
        });
      }
    }

    const indexes = indexDefinitions(schema.cloud_agent_worktrees);
    const ownerScope = indexes.get(OWNER_SCOPE_INDEX);
    const activeOwner = indexes.get(ACTIVE_OWNER_INDEX);
    const inFlight = indexes.get(IN_FLIGHT_INDEX);
    if (!ownerScope || !activeOwner || !inFlight) {
      throw new Error('missing cloud_agent_worktrees index');
    }

    const sweepBefore = planInFlightDeletionSweep(ownerScope, rows);
    const sweepAfter = planInFlightDeletionSweep(inFlight, rows);
    expect(sweepBefore.scannedRows).toBe(rows.length);
    expect(sweepAfter.scannedRows).toBe(10);
    expect(sweepAfter.scannedRows).toBeLessThan(sweepBefore.scannedRows);

    const readBefore = planOwnerScopeRead(ownerScope, rows, 'user-0', 'org-1');
    const readAfter = planOwnerScopeRead(activeOwner, rows, 'user-0', 'org-1');
    expect(readBefore).toEqual({ scannedRows: 40, sorts: 1 });
    expect(readAfter).toEqual({ scannedRows: 20, sorts: 0 });
    expect(readAfter.scannedRows).toBeLessThan(readBefore.scannedRows);
  });
});
