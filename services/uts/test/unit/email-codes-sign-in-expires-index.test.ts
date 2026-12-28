import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { DRIZZLE_DIR, applyMigrations } from '../../scripts/migrator';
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

const INDEX = 'email_codes_sign_in_expires_idx';
const PREDICATE = `(purpose = ANY (ARRAY['sign_in'::uts.email_code_purpose, 'mailbox_recovery'::uts.email_code_purpose]))`;
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."email_codes" USING btree ("expires_at") WHERE ${PREDICATE};`;
const QUALIFIED = `"uts"."${INDEX}"`;
const MIGRATION_TAG = '0170_email_codes_sign_in_expires_idx';

describe('email_codes sign-in expiry partial index', () => {
  it('declares the partial expiry index and preserves existing email_codes indexes', () => {
    const indexes = getTableConfig(emailCodes).indexes;
    expect(indexes.map(({ config }) => config.name)).toEqual(
      expect.arrayContaining([
        'email_codes_expires_idx',
        'email_codes_lookup_idx',
        'email_codes_email_hash_purpose_created_idx',
        'email_codes_open_sign_in_email_idx',
        'email_codes_account_idx',
        INDEX,
      ])
    );
    const config = indexes.find(({ config }) => config.name === INDEX)?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    const columns = config!.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    });
    expect(columns).toEqual(['expires_at']);
    expect(config!.where).toBeDefined();
    expect(new PgDialect().sqlToQuery(config!.where!).sql).toBe(PREDICATE);
  });

  it('ships a single non-transactional concurrent-index statement in the Drizzle journal', async () => {
    const migration = await assertIndexMigrationJournal({
      idx: 170,
      tag: MIGRATION_TAG,
      previousIdx: 169,
      statements: [STATEMENT],
    });
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 170);
    expect(entry).toMatchObject({
      idx: 170,
      version: '7',
      when: 1800006400000,
      tag: MIGRATION_TAG,
      breakpoints: true,
    });
    const sql = await readFile(path.join(DRIZZLE_DIR, `${MIGRATION_TAG}.sql`), 'utf8');
    expect(sql.trim()).toBe(STATEMENT);
    expect(sql).not.toMatch(/\b(?:BEGIN|COMMIT|ROLLBACK|DROP\s+INDEX|IF\s+NOT\s+EXISTS)\b/i);
    expect(migration.name).toContain(MIGRATION_TAG);
  });

  it('builds the index outside a transaction with lifted timeouts', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient();

    await applyMigrations(client, [migration]);

    assertConcurrentIndexBuildLifecycle({
      queries,
      statements: [STATEMENT],
      migration,
      applied,
    });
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
