import { is } from 'drizzle-orm';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import { workspaceSidebarGrants, worktreeRuntimeGrants } from '../../src/db/tables';
import {
  assertConcurrentIndexBuildLifecycle,
  assertIndexBuildFailureCleanup,
  assertIndexMigrationJournal,
  assertIndexPrunedBeforeRebuild,
  assertMigrationRecorded,
  assertValidIndexesSkipped,
  fakeMigrationClient,
  migrationByTag,
} from './migration-test-support';

const WORKTREE_BROWSER_INDEX = 'worktree_runtime_grants_browser_session_idx';
const WORKTREE_ACCOUNT_ORG_INDEX = 'worktree_runtime_grants_account_org_idx';
const SIDEBAR_BROWSER_INDEX = 'workspace_sidebar_grants_browser_session_idx';
const SIDEBAR_ACCOUNT_ORG_INDEX = 'workspace_sidebar_grants_account_org_idx';
const MIGRATION_TAG = '0109_workspace_grant_indexes';

const STATEMENTS = [
  `CREATE INDEX CONCURRENTLY "${WORKTREE_BROWSER_INDEX}" ON "uts"."worktree_runtime_grants" USING btree ("browser_session_id");`,
  `CREATE INDEX CONCURRENTLY "${WORKTREE_ACCOUNT_ORG_INDEX}" ON "uts"."worktree_runtime_grants" USING btree ("account_id","org_id");`,
  `CREATE INDEX CONCURRENTLY "${SIDEBAR_BROWSER_INDEX}" ON "uts"."workspace_sidebar_grants" USING btree ("browser_session_id");`,
  `CREATE INDEX CONCURRENTLY "${SIDEBAR_ACCOUNT_ORG_INDEX}" ON "uts"."workspace_sidebar_grants" USING btree ("account_id","org_id");`,
];
const QUALIFEDS = [
  `"uts"."${WORKTREE_BROWSER_INDEX}"`,
  `"uts"."${WORKTREE_ACCOUNT_ORG_INDEX}"`,
  `"uts"."${SIDEBAR_BROWSER_INDEX}"`,
  `"uts"."${SIDEBAR_ACCOUNT_ORG_INDEX}"`,
];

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
    await assertIndexMigrationJournal({
      idx: 109,
      tag: MIGRATION_TAG,
      previousIdx: 108,
      statements: STATEMENTS,
    });
    expect(STATEMENTS).toHaveLength(4);
    for (const statement of STATEMENTS) {
      expect(statement).toMatch(/^CREATE INDEX CONCURRENTLY "/);
      expect(statement).not.toContain('WHERE');
    }
  });

  it('builds the indexes outside a transaction, then records the migration', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient();

    await applyMigrations(client, [migration]);

    assertConcurrentIndexBuildLifecycle({ queries, statements: STATEMENTS, migration, applied });
  });

  it('skips valid indexes and drops INVALID ones before rebuilding', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const invalid = QUALIFEDS[0]!;
    const valid = QUALIFEDS[3]!;
    const { client, queries, applied } = fakeMigrationClient({
      valid: {
        [invalid]: false,
        [valid]: true,
      },
    });

    await applyMigrations(client, [migration]);

    assertIndexPrunedBeforeRebuild(queries, invalid, STATEMENTS[0]!);
    assertValidIndexesSkipped(queries, [STATEMENTS[3]!], [valid]);
    const creates = queries
      .map(query => query.text.trim())
      .filter(text => STATEMENTS.includes(text));
    expect(creates).toEqual([STATEMENTS[0], STATEMENTS[1], STATEMENTS[2]]);
    assertMigrationRecorded(applied, migration);
  });

  it('resets session state and records nothing when an index build fails', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    assertIndexBuildFailureCleanup({ queries, statements: STATEMENTS, applied });
  });
});
