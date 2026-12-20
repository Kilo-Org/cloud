import { is } from 'drizzle-orm';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import {
  expectConcurrentIndexBuildFailure,
  expectConcurrentIndexMigration,
  expectConcurrentIndexRun,
  fakeMigrationClient,
  loadIndexMigration,
} from '../migration-index-support';
import { accountImportReceipts } from '../../src/db/tables';

const INDEX = 'account_import_receipts_provider_subject_idx';
const CREATE_STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."account_import_receipts" USING btree ("provider","provider_subject");`;
const STATEMENTS = [CREATE_STATEMENT];
const QUALIFIED = `"uts"."${INDEX}"`;

describe('account_import_receipts (provider, provider_subject) index', () => {
  it('declares the non-partial composite index alongside the primary key', () => {
    const config = getTableConfig(accountImportReceipts);
    const indexes = config.indexes;
    expect(indexes.map(({ config }) => config.name)).toEqual([INDEX]);
    const indexConfig = indexes.find(({ config }) => config.name === INDEX)!.config;
    expect(indexConfig.unique).toBe(false);
    expect(indexConfig.method).toBe('btree');
    const columns = indexConfig.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    });
    expect(columns).toEqual(['provider', 'provider_subject']);
    expect(indexConfig.where).toBeUndefined();
    expect(
      config.foreignKeys.some(
        foreignKey => foreignKey.getName() === 'account_import_receipts_method_fkey'
      )
    ).toBe(true);
    expect(config.primaryKeys.map(({ columns }) => columns.map(column => column.name))).toEqual([
      ['account_id', 'provider', 'provider_subject'],
    ]);
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await expectConcurrentIndexMigration({
      idx: 130,
      tag: '0130_account_import_receipts_provider_subject_idx',
      statements: STATEMENTS,
    });
  });

  it('builds the index outside a transaction with lifted timeouts', async () => {
    const migration = await loadIndexMigration('0130_account_import_receipts_provider_subject_idx');
    await expectConcurrentIndexRun(migration, STATEMENTS);
  });

  it('recovers an INVALID index and leaves an already-valid one alone', async () => {
    const migration = await loadIndexMigration('0130_account_import_receipts_provider_subject_idx');

    const validRun = fakeMigrationClient({ valid: { [QUALIFIED]: true } });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => query.text.trim() === CREATE_STATEMENT)).toBe(false);
    expect(
      validRun.queries.some(
        query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED}`
      )
    ).toBe(false);

    const invalidRun = fakeMigrationClient({ valid: { [QUALIFIED]: false } });
    await applyMigrations(invalidRun.client, [migration]);
    const dropInvalid = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED}`
    );
    const create = invalidRun.queries.findIndex(query => query.text.trim() === CREATE_STATEMENT);
    expect(dropInvalid).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(dropInvalid);
  });

  it('records nothing when the index build fails', async () => {
    const migration = await loadIndexMigration('0130_account_import_receipts_provider_subject_idx');
    await expectConcurrentIndexBuildFailure(migration, STATEMENTS);
  });
});
