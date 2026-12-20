import { is } from 'drizzle-orm';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import {
  expectConcurrentIndexBuildFailure,
  expectConcurrentIndexMigration,
  expectConcurrentIndexRun,
  fakeMigrationClient,
  loadIndexMigration,
} from '../migration-index-support';
import { workspaceSidebarGrants, worktreeRuntimeGrants } from '../../src/db/tables';

const WORKTREE_BROWSER_INDEX = 'worktree_runtime_grants_browser_session_idx';
const WORKTREE_ACCOUNT_ORG_INDEX = 'worktree_runtime_grants_account_org_idx';
const SIDEBAR_BROWSER_INDEX = 'workspace_sidebar_grants_browser_session_idx';
const SIDEBAR_ACCOUNT_ORG_INDEX = 'workspace_sidebar_grants_account_org_idx';

type TableIndex = {
  columns: (string | undefined)[];
  unique: boolean;
  where: unknown;
};

function tableIndexes(table: Parameters<typeof getTableConfig>[0]): Map<string, TableIndex> {
  const entries: [string, TableIndex][] = [];
  for (const { config } of getTableConfig(table).indexes) {
    if (!config.name) continue;
    entries.push([
      config.name,
      {
        columns: config.columns.map(column =>
          is(column, IndexedColumn) ? column.name : undefined
        ),
        unique: config.unique,
        where: config.where,
      },
    ]);
  }
  return new Map(entries);
}

describe('workspace grant foreign-key and account/org indexes', () => {
  it('declares all four non-unique unfiltered indexes on the Drizzle tables', () => {
    const worktree = tableIndexes(worktreeRuntimeGrants);
    expect(worktree.get(WORKTREE_BROWSER_INDEX)).toEqual({
      columns: ['browser_session_id'],
      unique: false,
      where: undefined,
    });
    expect(worktree.get(WORKTREE_ACCOUNT_ORG_INDEX)).toEqual({
      columns: ['account_id', 'org_id'],
      unique: false,
      where: undefined,
    });
    expect(worktree.has('worktree_runtime_grants_destination_idx')).toBe(true);

    const sidebar = tableIndexes(workspaceSidebarGrants);
    expect(sidebar.get(SIDEBAR_BROWSER_INDEX)).toEqual({
      columns: ['browser_session_id'],
      unique: false,
      where: undefined,
    });
    expect(sidebar.get(SIDEBAR_ACCOUNT_ORG_INDEX)).toEqual({
      columns: ['account_id', 'org_id'],
      unique: false,
      where: undefined,
    });
  });

  it('publishes the migration as concurrent-index-only statements in the journal', async () => {
    const { statements } = await expectConcurrentIndexMigration({
      idx: 109,
      tag: '0109_workspace_grant_indexes',
    });
    expect(statements).toHaveLength(4);
    for (const statement of statements) {
      expect(statement).toMatch(/^CREATE INDEX CONCURRENTLY "/);
      expect(statement).not.toContain('WHERE');
    }
    const expected = [
      {
        name: WORKTREE_BROWSER_INDEX,
        table: 'worktree_runtime_grants',
        columns: '"browser_session_id"',
      },
      {
        name: WORKTREE_ACCOUNT_ORG_INDEX,
        table: 'worktree_runtime_grants',
        columns: '"account_id","org_id"',
      },
      {
        name: SIDEBAR_BROWSER_INDEX,
        table: 'workspace_sidebar_grants',
        columns: '"browser_session_id"',
      },
      {
        name: SIDEBAR_ACCOUNT_ORG_INDEX,
        table: 'workspace_sidebar_grants',
        columns: '"account_id","org_id"',
      },
    ];
    statements.forEach((statement, index) => {
      const { name, table, columns } = expected[index]!;
      expect(statement).toBe(
        `CREATE INDEX CONCURRENTLY "${name}" ON "uts"."${table}" USING btree (${columns});`
      );
    });
  });

  it('builds the indexes outside a transaction, then records the migration', async () => {
    const migration = await loadIndexMigration('0109_workspace_grant_indexes');
    const statements = migration.sql
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(4);
    await expectConcurrentIndexRun(migration, statements);
  });

  it('skips valid indexes and drops INVALID ones before rebuilding', async () => {
    const migration = await loadIndexMigration('0109_workspace_grant_indexes');
    const invalid = `"uts"."${WORKTREE_BROWSER_INDEX}"`;
    const valid = `"uts"."${SIDEBAR_ACCOUNT_ORG_INDEX}"`;
    const { client, queries, applied } = fakeMigrationClient({
      valid: {
        [invalid]: false,
        [valid]: true,
      },
    });

    await applyMigrations(client, [migration]);

    const drop = queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${invalid}`
    );
    const creates = queries
      .map((query, index) => (query.text.startsWith('CREATE INDEX CONCURRENTLY') ? index : -1))
      .filter(index => index !== -1);
    expect(creates).toHaveLength(3);
    expect(queries[creates[0]!]?.text).toContain(WORKTREE_BROWSER_INDEX);
    expect(drop).toBeGreaterThan(-1);
    expect(drop).toBeLessThan(creates[0]!);
    expect(
      queries.some(query => query.text.includes(`DROP INDEX CONCURRENTLY IF EXISTS ${valid}`))
    ).toBe(false);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('resets session state and records nothing when an index build fails', async () => {
    const migration = await loadIndexMigration('0109_workspace_grant_indexes');
    const statements = migration.sql
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);
    await expectConcurrentIndexBuildFailure(migration, statements);
  });
});
