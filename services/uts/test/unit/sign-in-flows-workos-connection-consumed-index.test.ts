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
import { signInFlows } from '../../src/db/tables';

const INDEX = 'sign_in_flows_workos_connection_consumed_idx';
const INDEX_QUALIFIED = `"uts"."${INDEX}"`;
const PREDICATE =
  "((provider = 'workos'::uts.sign_in_provider) AND (intent = 'sign_in'::uts.sign_in_intent) AND (status = 'consumed'::uts.code_status))";
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."sign_in_flows" USING btree ("workos_connection_id","consumed_at") WHERE ${PREDICATE};`;
const isBuild = (text: string) => text.trim() === STATEMENT;

describe('sign_in_flows WorkOS consumed connection index', () => {
  it('declares the partial composite btree index on the Drizzle table', () => {
    const config = getTableConfig(signInFlows).indexes.find(
      ({ config }) => config.name === INDEX
    )?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    expect(
      config!.columns.map(column => (is(column, IndexedColumn) ? column.name : undefined))
    ).toEqual(['workos_connection_id', 'consumed_at']);
    expect(config!.where).toBeDefined();
    const predicate = new PgDialect().sqlToQuery(config!.where!).sql;
    expect(predicate).toBe(PREDICATE);
  });

  it('ships a single concurrent-index-only migration in the Drizzle journal', async () => {
    await expectConcurrentIndexMigration({
      idx: 135,
      tag: '0135_sign_in_flows_workos_connection_consumed_idx',
      statements: [STATEMENT],
    });
  });

  it('runs the index build outside a transaction with lifted timeouts, then records it', async () => {
    const migration = await loadIndexMigration('0135_sign_in_flows_workos_connection_consumed_idx');
    await expectConcurrentIndexRun(migration, [STATEMENT]);
  });

  it('skips an already-valid index on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await loadIndexMigration('0135_sign_in_flows_workos_connection_consumed_idx');

    const validRun = fakeMigrationClient({ valid: { [INDEX_QUALIFIED]: true } });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => isBuild(query.text))).toBe(false);
    expect(
      validRun.queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS'))
    ).toBe(false);
    expect(validRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const invalidRun = fakeMigrationClient({ valid: { [INDEX_QUALIFIED]: false } });
    await applyMigrations(invalidRun.client, [migration]);
    const drop = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${INDEX_QUALIFIED}`
    );
    const create = invalidRun.queries.findIndex(query => isBuild(query.text));
    expect(drop).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(drop);
    expect(invalidRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('resets session state and records nothing when the index build fails', async () => {
    const migration = await loadIndexMigration('0135_sign_in_flows_workos_connection_consumed_idx');
    await expectConcurrentIndexBuildFailure(migration, [STATEMENT]);
  });
});
