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
import { orgBotKeys } from '../../src/db/tables';

const INDEX = 'org_bot_keys_creator_org_idx';
const PREDICATE = `(status = ANY (ARRAY['active'::uts.bot_key_status, 'kept'::uts.bot_key_status]))`;
const CREATE_STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."org_bot_keys" USING btree ("created_by","org_id") WHERE ${PREDICATE};`;
const STATEMENTS = [CREATE_STATEMENT];
const QUALIFIED = `"uts"."${INDEX}"`;

describe('org_bot_keys (created_by, org_id) partial index', () => {
  it('declares the partial composite index alongside the existing indexes', () => {
    const indexes = getTableConfig(orgBotKeys).indexes;
    expect(indexes.map(({ config }) => config.name).sort()).toEqual([
      'org_bot_keys_active_creator_idx',
      'org_bot_keys_creator_idx',
      'org_bot_keys_creator_org_idx',
      'org_bot_keys_org_created_idx',
      'org_bot_keys_org_expires_live_idx',
    ]);
    const config = indexes.find(({ config }) => config.name === INDEX)?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    const dialect = new PgDialect();
    const columns = config!.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    });
    expect(columns).toEqual(['created_by', 'org_id']);
    expect(config!.where).toBeDefined();
    expect(dialect.sqlToQuery(config!.where!).sql).toBe(PREDICATE);
    const orgCreated = indexes.find(
      ({ config }) => config.name === 'org_bot_keys_org_created_idx'
    )?.config;
    expect(orgCreated).toBeDefined();
    for (const retained of ['org_bot_keys_active_creator_idx', 'org_bot_keys_creator_idx']) {
      expect(indexes.some(({ config }) => config.name === retained)).toBe(true);
    }
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await expectConcurrentIndexMigration({
      idx: 129,
      tag: '0129_org_bot_keys_creator_org_idx',
      statements: STATEMENTS,
    });
  });

  it('builds the replacement outside a transaction with lifted timeouts', async () => {
    const migration = await loadIndexMigration('0129_org_bot_keys_creator_org_idx');
    await expectConcurrentIndexRun(migration, STATEMENTS);
  });

  it('recovers an INVALID replacement index and leaves an already-valid one alone', async () => {
    const migration = await loadIndexMigration('0129_org_bot_keys_creator_org_idx');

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
    const migration = await loadIndexMigration('0129_org_bot_keys_creator_org_idx');
    await expectConcurrentIndexBuildFailure(migration, STATEMENTS);
  });
});
