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
import { thirdPartyGrantFamilies } from '../../src/db/tables';

const INDEX = 'third_party_grant_families_client_id_idx';
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."third_party_grant_families" USING btree ("client_id");`;
const QUALIFIED = `"uts"."${INDEX}"`;

describe('third_party_grant_families client_id index', () => {
  it('declares a non-partial btree index on client_id while keeping the active partial index', () => {
    const indexes = getTableConfig(thirdPartyGrantFamilies).indexes;
    const config = indexes.find(({ config }) => config.name === INDEX)?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    expect(
      config!.columns.map(column => {
        if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
        return column.name;
      })
    ).toEqual(['client_id']);
    expect(config!.where).toBeUndefined();

    const partial = indexes.find(
      ({ config }) => config.name === 'third_party_grant_families_client_idx'
    )?.config;
    expect(partial).toBeDefined();
    expect(partial!.where).toBeDefined();
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await expectConcurrentIndexMigration({
      idx: 125,
      tag: '0125_third_party_grant_families_client_id_idx',
      statements: [STATEMENT],
    });
  });

  it('runs the index build outside a transaction with lifted timeouts, then records it', async () => {
    const migration = await loadIndexMigration('0125_third_party_grant_families_client_id_idx');
    await expectConcurrentIndexRun(migration, [STATEMENT]);
  });

  it('skips an already-valid index on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await loadIndexMigration('0125_third_party_grant_families_client_id_idx');

    const validRun = fakeMigrationClient({ valid: true });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => query.text.trim() === STATEMENT)).toBe(false);
    expect(
      validRun.queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS'))
    ).toBe(false);
    expect(validRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const invalidRun = fakeMigrationClient({ valid: false });
    await applyMigrations(invalidRun.client, [migration]);
    const drop = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED}`
    );
    const create = invalidRun.queries.findIndex(query => query.text.trim() === STATEMENT);
    expect(drop).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(drop);
    expect(invalidRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('resets session state and records nothing when the index build fails', async () => {
    const migration = await loadIndexMigration('0125_third_party_grant_families_client_id_idx');
    await expectConcurrentIndexBuildFailure(migration, [STATEMENT]);
  });
});
