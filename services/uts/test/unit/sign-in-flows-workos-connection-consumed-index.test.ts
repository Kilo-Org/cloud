import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import { signInFlows } from '../../src/db/tables';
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

const INDEX = 'sign_in_flows_workos_connection_consumed_idx';
const INDEX_QUALIFIED = `"uts"."${INDEX}"`;
const PREDICATE =
  "((provider = 'workos'::uts.sign_in_provider) AND (intent = 'sign_in'::uts.sign_in_intent) AND (status = 'consumed'::uts.code_status))";
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."sign_in_flows" USING btree ("workos_connection_id","consumed_at") WHERE ${PREDICATE};`;
const MIGRATION_TAG = '0135_sign_in_flows_workos_connection_consumed_idx';

describe('sign_in_flows WorkOS consumed connection index', () => {
  it('declares the partial composite btree index on the Drizzle table', () => {
    const config = getTableConfig(signInFlows).indexes.find(
      ({ config }) => config.name === INDEX
    )?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    expect(
      config!.columns.map(column => (is(column, IndexedColumn) ? column.name : undefined))
    ).toEqual(['workos_connection_id', 'consumed_at']);
    expect(config!.where).toBeDefined();
    const predicate = new PgDialect().sqlToQuery(config!.where!).sql;
    expect(predicate).toBe(PREDICATE);
  });

  it('ships a single concurrent-index-only migration in the Drizzle journal', async () => {
    await assertIndexMigrationJournal({
      idx: 135,
      tag: MIGRATION_TAG,
      previousIdx: 134,
      statements: [STATEMENT],
    });
  });

  it('runs the index build outside a transaction with lifted timeouts, then records it', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient();

    await applyMigrations(client, [migration]);

    assertConcurrentIndexBuildLifecycle({ queries, statements: [STATEMENT], migration, applied });
  });

  it('skips an already-valid index on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);

    const validRun = fakeMigrationClient({ valid: { [INDEX_QUALIFIED]: true } });
    await applyMigrations(validRun.client, [migration]);
    assertValidIndexesSkipped(validRun.queries, [STATEMENT], [INDEX_QUALIFIED]);
    assertMigrationRecorded(validRun.applied, migration);

    const invalidRun = fakeMigrationClient({ valid: { [INDEX_QUALIFIED]: false } });
    await applyMigrations(invalidRun.client, [migration]);
    assertIndexPrunedBeforeRebuild(invalidRun.queries, INDEX_QUALIFIED, STATEMENT);
    assertMigrationRecorded(invalidRun.applied, migration);
  });

  it('resets session state and records nothing when the index build fails', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    assertIndexBuildFailureCleanup({ queries, statements: [STATEMENT], applied });
  });
});
