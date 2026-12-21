import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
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
  assertValidIndexesSkipped,
  fakeMigrationClient,
  migrationByTag,
} from './migration-test-support';

const MIGRATION_TAG = '0150_managed_service_account_credential_indexes';

type IndexCase = {
  table: PgTable;
  name: string;
  columns: string[];
  predicate: string;
  statement: string;
};

const CASES: IndexCase[] = [
  {
    table: thirdPartyConsents,
    name: 'third_party_consents_service_account_idx',
    columns: ['service_account_id'],
    predicate: `(status = 'active'::uts.credential_status)`,
    statement: `CREATE INDEX CONCURRENTLY "third_party_consents_service_account_idx" ON "uts"."third_party_consents" USING btree ("service_account_id") WHERE (status = 'active'::uts.credential_status);`,
  },
  {
    table: thirdPartyGrantFamilies,
    name: 'third_party_grant_families_service_account_idx',
    columns: ['service_account_id'],
    predicate: `(status = 'active'::uts.grant_status)`,
    statement: `CREATE INDEX CONCURRENTLY "third_party_grant_families_service_account_idx" ON "uts"."third_party_grant_families" USING btree ("service_account_id") WHERE (status = 'active'::uts.grant_status);`,
  },
  {
    table: authorizationCodes,
    name: 'authorization_codes_issued_service_account_idx',
    columns: ['service_account_id'],
    predicate: `(status = 'issued'::uts.code_status)`,
    statement: `CREATE INDEX CONCURRENTLY "authorization_codes_issued_service_account_idx" ON "uts"."authorization_codes" USING btree ("service_account_id") WHERE (status = 'issued'::uts.code_status);`,
  },
  {
    table: orgBotKeys,
    name: 'org_bot_keys_bot_user_live_idx',
    columns: ['bot_user_id'],
    predicate: `((bot_user_id IS NOT NULL) AND (status <> 'revoked'::uts.bot_key_status))`,
    statement: `CREATE INDEX CONCURRENTLY "org_bot_keys_bot_user_live_idx" ON "uts"."org_bot_keys" USING btree ("bot_user_id") WHERE ((bot_user_id IS NOT NULL) AND (status <> 'revoked'::uts.bot_key_status));`,
  },
];

const STATEMENTS = CASES.map(({ statement }) => statement);
const QUALIFIED = Object.fromEntries(CASES.map(({ name }) => [name, `"uts"."${name}"`]));

describe('managed service account credential lookup indexes', () => {
  it('declares partial btree indexes for the bound credential tables', () => {
    for (const { table, name, columns, predicate } of CASES) {
      const indexes = getTableConfig(table).indexes;
      const config = indexes.find(({ config }) => config.name === name)?.config;
      expect(config, name).toBeDefined();
      expect(config!.unique).toBe(false);
      expect(config!.method).toBe('btree');
      expect(
        config!.columns.map(column => {
          if (!is(column, IndexedColumn) || column.name === undefined) {
            throw new Error('Expected an indexed column');
          }
          return column.name;
        })
      ).toEqual(columns);
      expect(config!.where).toBeDefined();
      expect(new PgDialect().sqlToQuery(config!.where!).sql).toBe(predicate);
    }
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await assertIndexMigrationJournal({
      idx: 150,
      tag: MIGRATION_TAG,
      previousIdx: 149,
      statements: STATEMENTS,
    });
  });

  it('builds the indexes outside a transaction with lifted timeouts', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient();

    await applyMigrations(client, [migration]);

    assertConcurrentIndexBuildLifecycle({
      queries,
      statements: STATEMENTS,
      migration,
      applied,
    });
  });

  it('skips already-valid indexes on retry', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const validRun = fakeMigrationClient({
      valid: Object.fromEntries(CASES.map(({ name }) => [QUALIFIED[name], true])),
    });

    await applyMigrations(validRun.client, [migration]);

    assertValidIndexesSkipped(
      validRun.queries,
      STATEMENTS,
      CASES.map(({ name }) => QUALIFIED[name]!)
    );
  });
});
