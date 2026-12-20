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
import { runtimeHandles } from '../../src/db/tables';

const INDEX = 'runtime_handles_expires_idx';
const CREATE_STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."runtime_handles" USING btree ("expires_at");`;
const STATEMENTS = [CREATE_STATEMENT];
const QUALIFIED = `"uts"."${INDEX}"`;

describe('runtime_handles expires_at index', () => {
  it('declares the non-partial expires_at btree index on runtime_handles', () => {
    const config = getTableConfig(runtimeHandles);
    const indexes = config.indexes;
    expect(indexes.map(({ config }) => config.name)).toEqual([INDEX]);
    const indexConfig = indexes.find(({ config }) => config.name === INDEX)!.config;
    expect(indexConfig.unique).toBe(false);
    expect(indexConfig.method).toBe('btree');
    const columns = indexConfig.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    });
    expect(columns).toEqual(['expires_at']);
    expect(indexConfig.where).toBeUndefined();
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await expectConcurrentIndexMigration({
      idx: 131,
      tag: '0131_runtime_handles_expires_idx',
      statements: STATEMENTS,
    });
  });

  it('builds the index outside a transaction with lifted timeouts', async () => {
    const migration = await loadIndexMigration('0131_runtime_handles_expires_idx');
    await expectConcurrentIndexRun(migration, STATEMENTS);
  });

  it('recovers an INVALID index and leaves an already-valid one alone', async () => {
    const migration = await loadIndexMigration('0131_runtime_handles_expires_idx');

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
    const migration = await loadIndexMigration('0131_runtime_handles_expires_idx');
    await expectConcurrentIndexBuildFailure(migration, STATEMENTS);
  });
});
