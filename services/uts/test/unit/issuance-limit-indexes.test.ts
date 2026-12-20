import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import { authorizationCodes, refreshGrants, thirdPartyGrantFamilies } from '../../src/db/tables';
import {
  assertConcurrentIndexBuildLifecycle,
  assertIndexBuildFailureCleanup,
  assertIndexMigrationJournal,
  assertIndexPrunedBeforeRebuild,
  assertMigrationRecorded,
  assertValidIndexesSkipped,
  dropIndexStatement,
  fakeMigrationClient,
  migrationByTag,
} from './migration-test-support';

const ACCOUNT_EXPIRES = 'authorization_codes_account_expires_idx';
const REFRESH_REVOKED = 'refresh_grants_account_revoked_idx';
const THIRD_PARTY_REVOKED = 'third_party_grant_families_account_revoked_idx';
const MIGRATION_TAG = '0099_issuance_limit_indexes';

const STATEMENTS = [
  `CREATE INDEX CONCURRENTLY "${ACCOUNT_EXPIRES}" ON "uts"."authorization_codes" USING btree ("account_id","expires_at");`,
  `CREATE INDEX CONCURRENTLY "${REFRESH_REVOKED}" ON "uts"."refresh_grants" USING btree ("account_id","revoked_at" DESC NULLS FIRST) WHERE (revoked_at IS NOT NULL);`,
  `CREATE INDEX CONCURRENTLY "${THIRD_PARTY_REVOKED}" ON "uts"."third_party_grant_families" USING btree ("account_id","revoked_at" DESC NULLS FIRST) WHERE (revoked_at IS NOT NULL);`,
];
const QUALIFIED: Record<string, string> = {
  [ACCOUNT_EXPIRES]: `"uts"."${ACCOUNT_EXPIRES}"`,
  [REFRESH_REVOKED]: `"uts"."${REFRESH_REVOKED}"`,
  [THIRD_PARTY_REVOKED]: `"uts"."${THIRD_PARTY_REVOKED}"`,
};

function indexConfig(
  table: Parameters<typeof getTableConfig>[0],
  name: string
): ReturnType<typeof getTableConfig>['indexes'][number]['config'] {
  const config = getTableConfig(table).indexes.find(({ config }) => config.name === name)?.config;
  expect(config, name).toBeDefined();
  return config!;
}

function columns(config: ReturnType<typeof indexConfig>) {
  return config.columns.map(column => {
    if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
    return {
      name: column.name,
      option:
        (column.indexConfig.order === 'desc' ? 1 : 0) +
        (column.indexConfig.nulls === 'first' ? 2 : 0),
    };
  });
}

describe('issuance limit indexes', () => {
  it('declares the account/expires index on authorization_codes', () => {
    const config = indexConfig(authorizationCodes, ACCOUNT_EXPIRES);
    expect(config.unique).toBe(false);
    expect(config.method).toBe('btree');
    expect(columns(config)).toEqual([
      { name: 'account_id', option: 0 },
      { name: 'expires_at', option: 0 },
    ]);
    expect(config.where).toBeUndefined();
  });

  it('declares the partial revoked indexes on refresh_grants and third_party_grant_families', () => {
    for (const [table, name] of [
      [refreshGrants, REFRESH_REVOKED],
      [thirdPartyGrantFamilies, THIRD_PARTY_REVOKED],
    ] as const) {
      const config = indexConfig(table, name);
      expect(config.unique).toBe(false);
      expect(config.method).toBe('btree');
      expect(columns(config)).toEqual([
        { name: 'account_id', option: 0 },
        { name: 'revoked_at', option: 3 },
      ]);
      expect(config.where).toBeDefined();
      expect(new PgDialect().sqlToQuery(config.where!).sql).toBe('(revoked_at IS NOT NULL)');
    }
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await assertIndexMigrationJournal({
      idx: 99,
      tag: MIGRATION_TAG,
      previousIdx: 98,
      statements: STATEMENTS,
    });
  });

  it('runs all index builds outside a transaction with lifted timeouts, then records them', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient();

    await applyMigrations(client, [migration]);

    assertConcurrentIndexBuildLifecycle({ queries, statements: STATEMENTS, migration, applied });
  });

  it('skips already-valid indexes on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);

    const validRun = fakeMigrationClient({
      valid: {
        [QUALIFIED[ACCOUNT_EXPIRES]]: true,
        [QUALIFIED[REFRESH_REVOKED]]: true,
        [QUALIFIED[THIRD_PARTY_REVOKED]]: true,
      },
    });
    await applyMigrations(validRun.client, [migration]);
    assertValidIndexesSkipped(validRun.queries, STATEMENTS, Object.values(QUALIFIED));
    assertMigrationRecorded(validRun.applied, migration);

    const invalidRun = fakeMigrationClient({
      valid: {
        [QUALIFIED[ACCOUNT_EXPIRES]]: true,
        [QUALIFIED[REFRESH_REVOKED]]: false,
      },
    });
    await applyMigrations(invalidRun.client, [migration]);
    assertIndexPrunedBeforeRebuild(invalidRun.queries, QUALIFIED[REFRESH_REVOKED]!, STATEMENTS[1]!);
    assertValidIndexesSkipped(invalidRun.queries, [STATEMENTS[0]!], [QUALIFIED[ACCOUNT_EXPIRES]!]);
    expect(
      invalidRun.queries
        .filter(query => query.text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS'))
        .map(query => query.text)
    ).toEqual([dropIndexStatement(QUALIFIED[REFRESH_REVOKED]!)]);
    expect(invalidRun.queries.some(query => query.text.trim() === STATEMENTS[2])).toBe(true);
    assertMigrationRecorded(invalidRun.applied, migration);
  });

  it('resets session state and records nothing when an index build fails', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    assertIndexBuildFailureCleanup({ queries, statements: STATEMENTS, applied });
  });
});
