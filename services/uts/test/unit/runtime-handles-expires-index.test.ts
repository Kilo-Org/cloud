import { is } from 'drizzle-orm';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import { runtimeHandles } from '../../src/db/tables';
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

const INDEX = 'runtime_handles_expires_idx';
const CREATE_STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."runtime_handles" USING btree ("expires_at");`;
const STATEMENTS = [CREATE_STATEMENT];
const QUALIFIED = `"uts"."${INDEX}"`;
const MIGRATION_TAG = '0131_runtime_handles_expires_idx';

describe('runtime_handles expires_at index', () => {
  it('declares the non-partial expires_at btree index on runtime_handles', () => {
    const config = getTableConfig(runtimeHandles);
    const indexes = config.indexes;
    expect(indexes.map(({ config }) => config.name)).toEqual([INDEX]);
    const indexConfig = indexes.find(({ config }) => config.name === INDEX)!.config;
    expect(indexConfig.unique).toBe(false);
    expect(indexConfig.method).toBe('btree');
    const columns = indexConfig.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    });
    expect(columns).toEqual(['expires_at']);
    expect(indexConfig.where).toBeUndefined();
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await assertIndexMigrationJournal({
      idx: 131,
      tag: MIGRATION_TAG,
      previousIdx: 130,
      statements: STATEMENTS,
    });
  });

  it('builds the index outside a transaction with lifted timeouts', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient({ valid: { [QUALIFIED]: undefined } });

    await applyMigrations(client, [migration]);

    assertConcurrentIndexBuildLifecycle({ queries, statements: STATEMENTS, migration, applied });
  });

  it('recovers an INVALID index and leaves an already-valid one alone', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);

    const validRun = fakeMigrationClient({ valid: { [QUALIFIED]: true } });
    await applyMigrations(validRun.client, [migration]);
    assertValidIndexesSkipped(validRun.queries, STATEMENTS, [QUALIFIED]);

    const invalidRun = fakeMigrationClient({ valid: { [QUALIFIED]: false } });
    await applyMigrations(invalidRun.client, [migration]);
    assertIndexPrunedBeforeRebuild(invalidRun.queries, QUALIFIED, CREATE_STATEMENT);
    assertMigrationRecorded(invalidRun.applied, migration);
  });

  it('records nothing when the index build fails', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    assertIndexBuildFailureCleanup({ queries, statements: STATEMENTS, applied });
  });
});
