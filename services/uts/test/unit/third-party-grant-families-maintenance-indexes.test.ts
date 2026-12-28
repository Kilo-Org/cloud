import { is } from 'drizzle-orm';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import { thirdPartyGrantFamilies } from '../../src/db/tables';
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

const EXPIRES = 'third_party_grant_families_expires_idx';
const REVOKED = 'third_party_grant_families_revoked_idx';
const EXPIRES_STATEMENT = `CREATE INDEX CONCURRENTLY "${EXPIRES}" ON "uts"."third_party_grant_families" USING btree ("expires_at");`;
const REVOKED_STATEMENT = `CREATE INDEX CONCURRENTLY "${REVOKED}" ON "uts"."third_party_grant_families" USING btree ("id") WHERE (status = 'revoked'::uts.grant_status);`;
const QUALIFIED: Record<string, string> = {
  [EXPIRES]: `"uts"."${EXPIRES}"`,
  [REVOKED]: `"uts"."${REVOKED}"`,
};
const STATEMENTS = [EXPIRES_STATEMENT, REVOKED_STATEMENT];
const MIGRATION_TAG = '0126_third_party_grant_families_maintenance_indexes';

function indexedColumns(config: { columns: unknown[] }): string[] {
  return config.columns.map(column => {
    if (!is(column, IndexedColumn) || column.name === undefined) {
      throw new Error('Expected an indexed column');
    }
    return column.name;
  });
}

describe('third_party_grant_families maintenance indexes', () => {
  it('declares expiry and revoked partial indexes while preserving existing indexes', () => {
    const indexes = getTableConfig(thirdPartyGrantFamilies).indexes;
    const expires = indexes.find(({ config }) => config.name === EXPIRES)?.config;
    expect(expires).toBeDefined();
    expect(expires!.unique).toBe(false);
    expect(expires!.method).toBe('btree');
    expect(indexedColumns(expires!)).toEqual(['expires_at']);
    expect(expires!.where).toBeUndefined();

    const revoked = indexes.find(({ config }) => config.name === REVOKED)?.config;
    expect(revoked).toBeDefined();
    expect(revoked!.unique).toBe(false);
    expect(revoked!.method).toBe('btree');
    expect(indexedColumns(revoked!)).toEqual(['id']);
    expect(revoked!.where).toBeDefined();

    const names = indexes.map(({ config }) => config.name);
    for (const existing of [
      'third_party_grant_families_account_idx',
      'third_party_grant_families_account_revoked_idx',
      'third_party_grant_families_client_idx',
      'third_party_grant_families_client_id_idx',
      'third_party_grant_families_consent_idx',
    ]) {
      expect(names).toContain(existing);
    }
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await assertIndexMigrationJournal({
      idx: 126,
      tag: MIGRATION_TAG,
      previousIdx: 125,
      statements: STATEMENTS,
    });
  });

  it('runs the index build outside a transaction with lifted timeouts, then records it', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient();

    await applyMigrations(client, [migration]);

    assertConcurrentIndexBuildLifecycle({ queries, statements: STATEMENTS, migration, applied });
  });

  it('skips already-valid indexes on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);

    const validRun = fakeMigrationClient({ valid: true });
    await applyMigrations(validRun.client, [migration]);
    assertValidIndexesSkipped(validRun.queries, STATEMENTS, Object.values(QUALIFIED));
    assertMigrationRecorded(validRun.applied, migration);

    const invalidRun = fakeMigrationClient({ valid: false });
    await applyMigrations(invalidRun.client, [migration]);
    assertIndexPrunedBeforeRebuild(invalidRun.queries, QUALIFIED[EXPIRES]!, EXPIRES_STATEMENT);
    assertMigrationRecorded(invalidRun.applied, migration);
  });

  it('resets session state and records nothing when the index build fails', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    assertIndexBuildFailureCleanup({ queries, statements: STATEMENTS, applied });
  });
});
