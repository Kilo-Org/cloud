import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import { oidcTrustPolicies } from '../../src/db/tables';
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

const ORG_CREATED = 'oidc_trust_policies_org_created_idx';
const CREATOR = 'oidc_trust_policies_creator_active_idx';
const ORG_CREATED_STATEMENT = `CREATE INDEX CONCURRENTLY "${ORG_CREATED}" ON "uts"."oidc_trust_policies" USING btree ("org_id","created_at");`;
const CREATOR_STATEMENT = `CREATE INDEX CONCURRENTLY "${CREATOR}" ON "uts"."oidc_trust_policies" USING btree ("created_by") WHERE (status = 'active'::text);`;
const STATEMENTS = [ORG_CREATED_STATEMENT, CREATOR_STATEMENT];
const QUALIFIED = [`"uts"."${ORG_CREATED}"`, `"uts"."${CREATOR}"`] as const;
const MIGRATION_TAG = '0160_oidc_trust_policies_cap_and_creator_idx';

function declaredIndex(name: string) {
  const config = getTableConfig(oidcTrustPolicies).indexes.find(
    ({ config }) => config.name === name
  )?.config;
  if (!config) throw new Error(`${name} is not declared`);
  return {
    columns: config.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    }),
    where: config.where && new PgDialect().sqlToQuery(config.where).sql,
  };
}

describe('oidc_trust_policies hourly cap and creator indexes', () => {
  it('covers revoked rows for the hourly cap and only active rows by creator', () => {
    expect(declaredIndex(ORG_CREATED)).toEqual({
      columns: ['org_id', 'created_at'],
      where: undefined,
    });
    expect(declaredIndex(CREATOR)).toEqual({
      columns: ['created_by'],
      where: "(status = 'active'::text)",
    });
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await assertIndexMigrationJournal({
      idx: 160,
      tag: MIGRATION_TAG,
      previousIdx: 159,
      statements: STATEMENTS,
    });
  });

  it('runs the index builds outside a transaction with lifted timeouts, then records them', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient();

    await applyMigrations(client, [migration]);

    assertConcurrentIndexBuildLifecycle({ queries, statements: STATEMENTS, migration, applied });
  });

  it('skips valid indexes on retry and drops INVALID ones before rebuilding', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);

    const validRun = fakeMigrationClient({ valid: true });
    await applyMigrations(validRun.client, [migration]);
    assertValidIndexesSkipped(validRun.queries, STATEMENTS, [...QUALIFIED]);
    assertMigrationRecorded(validRun.applied, migration);

    const invalidRun = fakeMigrationClient({ valid: false });
    await applyMigrations(invalidRun.client, [migration]);
    assertIndexPrunedBeforeRebuild(invalidRun.queries, QUALIFIED[0], ORG_CREATED_STATEMENT);
    assertIndexPrunedBeforeRebuild(invalidRun.queries, QUALIFIED[1], CREATOR_STATEMENT);
    assertMigrationRecorded(invalidRun.applied, migration);
  });

  it('resets session state and records nothing when an index build fails', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    assertIndexBuildFailureCleanup({ queries, statements: STATEMENTS, applied });
  });
});
