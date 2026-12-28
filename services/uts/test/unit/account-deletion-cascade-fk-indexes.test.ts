import { is } from 'drizzle-orm';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import { emailCodes, tickets, webauthnChallenges } from '../../src/db/tables';
import {
  assertConcurrentIndexBuildLifecycle,
  assertIndexBuildFailureCleanup,
  assertIndexMigrationJournal,
  assertIndexPrunedBeforeRebuild,
  assertValidIndexesSkipped,
  fakeMigrationClient,
  migrationByTag,
} from './migration-test-support';

const EMAIL_CODE_INDEX = 'email_codes_account_idx';
const WEBAUTHN_INDEX = 'webauthn_challenges_account_idx';
const TICKET_INDEX = 'tickets_account_idx';

const EMAIL_CODE_STATEMENT = `CREATE INDEX CONCURRENTLY "${EMAIL_CODE_INDEX}" ON "uts"."email_codes" USING btree ("account_id") WHERE (account_id IS NOT NULL);`;
const WEBAUTHN_STATEMENT = `CREATE INDEX CONCURRENTLY "${WEBAUTHN_INDEX}" ON "uts"."webauthn_challenges" USING btree ("account_id") WHERE (account_id IS NOT NULL);`;
const TICKET_STATEMENT = `CREATE INDEX CONCURRENTLY "${TICKET_INDEX}" ON "uts"."tickets" USING btree ("account_id");`;
const STATEMENTS = [EMAIL_CODE_STATEMENT, WEBAUTHN_STATEMENT, TICKET_STATEMENT];
const QUALIFIED = [
  `"uts"."${EMAIL_CODE_INDEX}"`,
  `"uts"."${WEBAUTHN_INDEX}"`,
  `"uts"."${TICKET_INDEX}"`,
];

const MIGRATION_TAG = '0143_account_deletion_cascade_fk_indexes';

function indexColumns(index: { config: { columns: unknown[] } }): string[] {
  return index.config.columns.map(column => {
    if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
    if (column.name === undefined) throw new Error('Expected an indexed column name');
    return column.name;
  });
}

describe('account-deletion cascade FK indexes', () => {
  it('declares the partial account_id indexes on email_codes and webauthn_challenges', () => {
    for (const [table, name] of [
      [emailCodes, EMAIL_CODE_INDEX],
      [webauthnChallenges, WEBAUTHN_INDEX],
    ] as const) {
      const index = getTableConfig(table).indexes.find(({ config }) => config.name === name);
      expect(index).toBeDefined();
      expect(index!.config.unique).toBe(false);
      expect(index!.config.method).toBe('btree');
      expect(indexColumns(index!)).toEqual(['account_id']);
      expect(index!.config.where).toBeDefined();
      expect(JSON.stringify(index!.config.where)).toContain('account_id IS NOT NULL');
    }
  });

  it('declares a non-partial account_id index on tickets', () => {
    const config = getTableConfig(tickets);
    const names = config.indexes.map(({ config }) => config.name);
    expect(names).toContain(TICKET_INDEX);
    expect(names).toContain('tickets_expires_idx');
    const index = config.indexes.find(({ config }) => config.name === TICKET_INDEX)!;
    expect(index.config.unique).toBe(false);
    expect(index.config.method).toBe('btree');
    expect(indexColumns(index)).toEqual(['account_id']);
    expect(index.config.where).toBeUndefined();
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await assertIndexMigrationJournal({
      idx: 143,
      tag: MIGRATION_TAG,
      previousIdx: 142,
      statements: STATEMENTS,
    });
  });

  it('builds all indexes outside a transaction with lifted timeouts', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient();

    await applyMigrations(client, [migration]);

    assertConcurrentIndexBuildLifecycle({ queries, statements: STATEMENTS, migration, applied });
  });

  it('skips already-valid indexes and recovers INVALID ones', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);

    const validRun = fakeMigrationClient({
      valid: { [QUALIFIED[0]!]: true, [QUALIFIED[1]!]: true, [QUALIFIED[2]!]: true },
    });
    await applyMigrations(validRun.client, [migration]);
    assertValidIndexesSkipped(validRun.queries, STATEMENTS, QUALIFIED);

    const invalidRun = fakeMigrationClient({
      valid: { [QUALIFIED[0]!]: true, [QUALIFIED[1]!]: false, [QUALIFIED[2]!]: undefined },
    });
    await applyMigrations(invalidRun.client, [migration]);
    assertValidIndexesSkipped(invalidRun.queries, [EMAIL_CODE_STATEMENT], [QUALIFIED[0]!]);
    assertIndexPrunedBeforeRebuild(invalidRun.queries, QUALIFIED[1]!, WEBAUTHN_STATEMENT);
    expect(invalidRun.queries.some(query => query.text.trim() === TICKET_STATEMENT)).toBe(true);
    assertValidIndexesSkipped(invalidRun.queries, [], [QUALIFIED[2]!]);
  });

  it('records nothing and resets session state when an index build fails', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    assertIndexBuildFailureCleanup({ queries, statements: STATEMENTS, applied });
  });
});
