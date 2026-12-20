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

const WORKTREE_INDEX = 'worktree_runtime_grants_deadline_idx';
const SIDEBAR_INDEX = 'workspace_sidebar_grants_expires_idx';
const STATEMENTS = [
  `CREATE INDEX CONCURRENTLY "${WORKTREE_INDEX}" ON "uts"."worktree_runtime_grants" USING btree ("deadline");`,
  `CREATE INDEX CONCURRENTLY "${SIDEBAR_INDEX}" ON "uts"."workspace_sidebar_grants" USING btree ("expires_at");`,
];

function expectExpiryIndex(
  table: Parameters<typeof getTableConfig>[0],
  name: string,
  column: string
) {
  const indexConfig = getTableConfig(table).indexes.find(
    ({ config }) => config.name === name
  )?.config;
  expect(indexConfig).toBeDefined();
  expect(indexConfig!.unique).toBe(false);
  expect(indexConfig!.method).toBe('btree');
  expect(indexConfig!.where).toBeUndefined();
  const columns = indexConfig!.columns.map(entry =>
    is(entry, IndexedColumn) ? entry.name : undefined
  );
  expect(columns).toEqual([column]);
}

describe('workspace grant expiry indexes', () => {
  it('declares non-unique unfiltered btree indexes on deadline and expires_at', () => {
    expectExpiryIndex(worktreeRuntimeGrants, WORKTREE_INDEX, 'deadline');
    expectExpiryIndex(workspaceSidebarGrants, SIDEBAR_INDEX, 'expires_at');
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await expectConcurrentIndexMigration({
      idx: 137,
      tag: '0137_workspace_grant_expiry_indexes',
      statements: STATEMENTS,
    });
  });

  it('builds the indexes outside a transaction with lifted timeouts', async () => {
    const migration = await loadIndexMigration('0137_workspace_grant_expiry_indexes');
    await expectConcurrentIndexRun(migration, STATEMENTS);
  });

  it('recovers an INVALID index and leaves an already-valid one alone', async () => {
    const migration = await loadIndexMigration('0137_workspace_grant_expiry_indexes');
    const valid = `"uts"."${WORKTREE_INDEX}"`;
    const invalid = `"uts"."${SIDEBAR_INDEX}"`;

    const validRun = fakeMigrationClient({ valid: { [valid]: true } });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => query.text.trim() === STATEMENTS[0])).toBe(false);
    expect(validRun.queries.some(query => query.text.trim() === STATEMENTS[1])).toBe(true);
    expect(
      validRun.queries.some(query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${valid}`)
    ).toBe(false);

    const invalidRun = fakeMigrationClient({ valid: { [invalid]: false } });
    await applyMigrations(invalidRun.client, [migration]);
    const dropInvalid = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${invalid}`
    );
    const create = invalidRun.queries.findIndex(query => query.text.trim() === STATEMENTS[1]);
    expect(dropInvalid).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(dropInvalid);
  });

  it('records nothing when the index build fails', async () => {
    const migration = await loadIndexMigration('0137_workspace_grant_expiry_indexes');
    await expectConcurrentIndexBuildFailure(migration, STATEMENTS);
  });
});
