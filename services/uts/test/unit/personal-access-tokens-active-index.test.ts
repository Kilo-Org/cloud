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
import { personalAccessTokens } from '../../src/db/tables';

const INDEX = 'personal_access_tokens_account_expires_active_idx';
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."personal_access_tokens" USING btree ("account_id","expires_at") WHERE (status = 'active'::uts.credential_status);`;
const QUALIFIED = `"uts"."${INDEX}"`;

describe('personal_access_tokens active account/expires index', () => {
  it('declares the partial account/expires index on personal_access_tokens', () => {
    const indexes = getTableConfig(personalAccessTokens).indexes;
    expect(
      indexes.find(({ config }) => config.name === 'personal_access_tokens_account_created_idx')
    ).toBeDefined();
    const config = indexes.find(({ config }) => config.name === INDEX)?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    const columns = config!.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    });
    expect(columns).toEqual(['account_id', 'expires_at']);
    expect(config!.where).toBeDefined();
    expect(new PgDialect().sqlToQuery(config!.where!).sql).toBe(
      "(status = 'active'::uts.credential_status)"
    );
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await expectConcurrentIndexMigration({
      idx: 134,
      tag: '0134_personal_access_tokens_account_expires_active_idx',
      statements: [STATEMENT],
    });
  });

  it('runs the index build outside a transaction with lifted timeouts, then records it', async () => {
    const migration = await loadIndexMigration(
      '0134_personal_access_tokens_account_expires_active_idx'
    );
    await expectConcurrentIndexRun(migration, [STATEMENT]);
  });

  it('skips an already-valid index on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await loadIndexMigration(
      '0134_personal_access_tokens_account_expires_active_idx'
    );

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
    const migration = await loadIndexMigration(
      '0134_personal_access_tokens_account_expires_active_idx'
    );
    await expectConcurrentIndexBuildFailure(migration, [STATEMENT]);
  });
});
