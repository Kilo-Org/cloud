import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import {
  expectConcurrentIndexBuildFailure,
  expectConcurrentIndexMigration,
  expectConcurrentIndexRun,
  fakeMigrationClient,
  loadIndexMigration,
} from '../migration-index-support';
import { authorizationCodes, refreshGrants, thirdPartyGrantFamilies } from '../../src/db/tables';

const ACCOUNT_EXPIRES = 'authorization_codes_account_expires_idx';
const REFRESH_REVOKED = 'refresh_grants_account_revoked_idx';
const THIRD_PARTY_REVOKED = 'third_party_grant_families_account_revoked_idx';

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
const isBuild = (text: string) => STATEMENTS.some(statement => text.trim() === statement);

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
    await expectConcurrentIndexMigration({
      idx: 99,
      tag: '0099_issuance_limit_indexes',
      statements: STATEMENTS,
    });
  });

  it('runs all index builds outside a transaction with lifted timeouts, then records them', async () => {
    const migration = await loadIndexMigration('0099_issuance_limit_indexes');
    await expectConcurrentIndexRun(migration, STATEMENTS);
  });

  it('skips already-valid indexes on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await loadIndexMigration('0099_issuance_limit_indexes');

    const validRun = fakeMigrationClient({
      valid: {
        [QUALIFIED[ACCOUNT_EXPIRES]]: true,
        [QUALIFIED[REFRESH_REVOKED]]: true,
        [QUALIFIED[THIRD_PARTY_REVOKED]]: true,
      },
    });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => isBuild(query.text))).toBe(false);
    expect(
      validRun.queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS'))
    ).toBe(false);
    expect(validRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const invalidRun = fakeMigrationClient({
      valid: {
        [QUALIFIED[ACCOUNT_EXPIRES]]: true,
        [QUALIFIED[REFRESH_REVOKED]]: false,
      },
    });
    await applyMigrations(invalidRun.client, [migration]);
    const drop = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED[REFRESH_REVOKED]}`
    );
    const refreshCreate = invalidRun.queries.findIndex(
      query => query.text.trim() === STATEMENTS[1]
    );
    expect(drop).toBeGreaterThan(-1);
    expect(refreshCreate).toBeGreaterThan(drop);
    expect(
      invalidRun.queries.some(
        query =>
          query.text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS') &&
          query.text !== `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED[REFRESH_REVOKED]}`
      )
    ).toBe(false);
    expect(invalidRun.queries.some(query => query.text.trim() === STATEMENTS[0])).toBe(false);
    expect(invalidRun.queries.some(query => query.text.trim() === STATEMENTS[2])).toBe(true);
    expect(invalidRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('resets session state and records nothing when an index build fails', async () => {
    const migration = await loadIndexMigration('0099_issuance_limit_indexes');
    await expectConcurrentIndexBuildFailure(migration, STATEMENTS);
  });
});
