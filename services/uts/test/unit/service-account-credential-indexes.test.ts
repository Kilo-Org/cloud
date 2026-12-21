import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import {
  authorizationCodes,
  orgBotKeys,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
} from '../../src/db/tables';
import {
  assertConcurrentIndexBuildLifecycle,
  assertIndexMigrationJournal,
  fakeMigrationClient,
  migrationByTag,
} from './migration-test-support';

type Table = Parameters<typeof getTableConfig>[0];

const MIGRATION_TAG = '0151_service_account_credential_indexes';

const CASES: {
  table: Table;
  tableName: string;
  index: string;
  column: string;
  predicate: string;
}[] = [
  {
    table: authorizationCodes,
    tableName: 'authorization_codes',
    index: 'authorization_codes_issued_service_account_idx',
    column: 'service_account_id',
    predicate: "((service_account_id IS NOT NULL) AND (status = 'issued'::uts.code_status))",
  },
  {
    table: orgBotKeys,
    tableName: 'org_bot_keys',
    index: 'org_bot_keys_bot_user_live_idx',
    column: 'bot_user_id',
    predicate: "((bot_user_id IS NOT NULL) AND (status <> 'revoked'::uts.bot_key_status))",
  },
  {
    table: thirdPartyConsents,
    tableName: 'third_party_consents',
    index: 'third_party_consents_service_account_idx',
    column: 'service_account_id',
    predicate: "((service_account_id IS NOT NULL) AND (status = 'active'::uts.credential_status))",
  },
  {
    table: thirdPartyGrantFamilies,
    tableName: 'third_party_grant_families',
    index: 'third_party_grant_families_service_account_idx',
    column: 'service_account_id',
    predicate: "((service_account_id IS NOT NULL) AND (status = 'active'::uts.grant_status))",
  },
];

const STATEMENTS = CASES.map(
  ({ tableName, index, column, predicate }) =>
    `CREATE INDEX CONCURRENTLY "${index}" ON "uts"."${tableName}" USING btree ("${column}") WHERE ${predicate};`
);

describe('service-account credential indexes', () => {
  it('declares the partial indexes beside the existing account indexes', () => {
    const dialect = new PgDialect();
    for (const { table, index, column, predicate } of CASES) {
      const config = getTableConfig(table).indexes.find(
        ({ config }) => config.name === index
      )?.config;
      if (!config || config.where === undefined) throw new Error(`Missing index ${index}`);
      expect(config.unique).toBe(false);
      expect(config.method).toBe('btree');
      const columns = config.columns.map(value => {
        if (!is(value, IndexedColumn) || value.name === undefined) {
          throw new Error('Expected an indexed column');
        }
        return value.name;
      });
      expect(columns).toEqual([column]);
      expect(dialect.sqlToQuery(config.where).sql).toBe(predicate);
    }
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await assertIndexMigrationJournal({
      idx: 151,
      tag: MIGRATION_TAG,
      previousIdx: 150,
      statements: STATEMENTS,
    });
  });

  it('builds the indexes outside a transaction with lifted timeouts', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient();

    await applyMigrations(client, [migration]);

    assertConcurrentIndexBuildLifecycle({ queries, statements: STATEMENTS, migration, applied });
  });
});
