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
import { oidcTrustPolicies } from '../../src/db/tables';

const INDEX = 'oidc_trust_policies_org_created_active_idx';
const INDEX_QUALIFIED = `"uts"."${INDEX}"`;
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."oidc_trust_policies" USING btree ("org_id","created_at" DESC NULLS FIRST) WHERE (status = 'active'::text);`;
const isBuild = (text: string) => text.trim() === STATEMENT;

describe('oidc_trust_policies org created_at index', () => {
  it('declares the partial btree index on the Drizzle table', () => {
    const config = getTableConfig(oidcTrustPolicies).indexes.find(
      ({ config }) => config.name === INDEX
    )?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    expect(
      config!.columns.map(column => {
        if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
        return {
          name: column.name,
          option:
            (column.indexConfig.order === 'desc' ? 1 : 0) +
            (column.indexConfig.nulls === 'first' ? 2 : 0),
        };
      })
    ).toEqual([
      { name: 'org_id', option: 0 },
      { name: 'created_at', option: 3 },
    ]);
    expect(config!.where).toBeDefined();
    const predicate = new PgDialect().sqlToQuery(config!.where!).sql;
    expect(predicate).toBe("(status = 'active'::text)");
  });

  it('ships a single concurrent-index-only migration in the Drizzle journal', async () => {
    await expectConcurrentIndexMigration({
      idx: 100,
      tag: '0100_oidc_trust_policies_org_created_idx',
      statements: [STATEMENT],
    });
  });

  it('runs the index build outside a transaction with lifted timeouts, then records it', async () => {
    const migration = await loadIndexMigration('0100_oidc_trust_policies_org_created_idx');
    await expectConcurrentIndexRun(migration, [STATEMENT]);
  });

  it('skips an already-valid index on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await loadIndexMigration('0100_oidc_trust_policies_org_created_idx');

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
    const migration = await loadIndexMigration('0100_oidc_trust_policies_org_created_idx');
    await expectConcurrentIndexBuildFailure(migration, [STATEMENT]);
  });
});
