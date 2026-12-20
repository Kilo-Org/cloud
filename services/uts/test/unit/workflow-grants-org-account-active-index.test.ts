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
import { workflowGrants } from '../../src/db/tables';

const INDEX = 'workflow_grants_org_account_active_idx';
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."workflow_grants" USING btree ("org_id","account_id") WHERE (status = 'active'::uts.grant_status);`;
const QUALIFIED = `"uts"."${INDEX}"`;

describe('workflow_grants active org/account index', () => {
  it('declares the partial org_id/account_id index on workflow_grants', () => {
    const config = getTableConfig(workflowGrants).indexes.find(
      ({ config }) => config.name === INDEX
    )?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    const columns = config!.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return {
        name: column.name,
        option:
          (column.indexConfig.order === 'desc' ? 1 : 0) +
          (column.indexConfig.nulls === 'first' ? 2 : 0),
      };
    });
    expect(columns).toEqual([
      { name: 'org_id', option: 0 },
      { name: 'account_id', option: 0 },
    ]);
    expect(new PgDialect().sqlToQuery(config!.where!).sql).toBe(
      `(status = 'active'::uts.grant_status)`
    );
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await expectConcurrentIndexMigration({
      idx: 144,
      tag: '0144_workflow_grants_org_account_active_idx',
      statements: [STATEMENT],
    });
  });

  it('runs the index build outside a transaction with lifted timeouts, then records it', async () => {
    const migration = await loadIndexMigration('0144_workflow_grants_org_account_active_idx');
    await expectConcurrentIndexRun(migration, [STATEMENT]);
  });

  it('skips an already-valid index on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await loadIndexMigration('0144_workflow_grants_org_account_active_idx');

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
    const migration = await loadIndexMigration('0144_workflow_grants_org_account_active_idx');
    await expectConcurrentIndexBuildFailure(migration, [STATEMENT]);
  });
});
