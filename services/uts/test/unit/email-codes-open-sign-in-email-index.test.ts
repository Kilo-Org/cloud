import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import { emailCodes } from '../../src/db/tables';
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

const INDEX = 'email_codes_open_sign_in_email_idx';
const PREDICATE = `((purpose = ANY (ARRAY['sign_in'::uts.email_code_purpose, 'mailbox_recovery'::uts.email_code_purpose])) AND (status = ANY (ARRAY['pending'::uts.email_code_status, 'exhausted'::uts.email_code_status])))`;
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."email_codes" USING btree ("email") WHERE ${PREDICATE};`;
const QUALIFIED = `"uts"."${INDEX}"`;

const MIGRATION_TAG = '0127_email_codes_open_sign_in_email_idx';

describe('email_codes open sign-in email index', () => {
  it('declares the partial email index on email_codes', () => {
    const config = getTableConfig(emailCodes).indexes.find(
      ({ config }) => config.name === INDEX
    )?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    const dialect = new PgDialect();
    const columns = config!.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    });
    expect(columns).toEqual(['email']);
    expect(config!.where).toBeDefined();
    expect(dialect.sqlToQuery(config!.where!).sql).toBe(PREDICATE);
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await assertIndexMigrationJournal({
      idx: 127,
      tag: MIGRATION_TAG,
      previousIdx: 126,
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

    const validRun = fakeMigrationClient({ valid: true });
    await applyMigrations(validRun.client, [migration]);
    assertValidIndexesSkipped(validRun.queries, [STATEMENT], [QUALIFIED]);
    assertMigrationRecorded(validRun.applied, migration);

    const invalidRun = fakeMigrationClient({ valid: false });
    await applyMigrations(invalidRun.client, [migration]);
    assertIndexPrunedBeforeRebuild(invalidRun.queries, QUALIFIED, STATEMENT);
    assertMigrationRecorded(invalidRun.applied, migration);
  });

  it('resets session state and records nothing when the index build fails', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    assertIndexBuildFailureCleanup({ queries, statements: [STATEMENT], applied });
  });
});
