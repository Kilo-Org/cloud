import { SQL, is } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import {
  expectConcurrentIndexBuildFailure,
  expectConcurrentIndexMigration,
  expectConcurrentIndexRun,
  fakeMigrationClient,
  loadIndexMigration,
} from '../migration-index-support';
import { botRuntimeDelegations } from '../../src/db/tables';

const INDEX = 'bot_runtime_delegations_automation_source_idx';
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."bot_runtime_delegations" USING btree (((automation_source ->> 'subject'::text)), ((automation_source ->> 'organizationId'::text))) WHERE ((revoked_at IS NULL) AND (automation_source IS NOT NULL));`;
const QUALIFIED = `"uts"."${INDEX}"`;

describe('bot_runtime_delegations automation_source index', () => {
  it('declares the partial expression index on bot_runtime_delegations', () => {
    const config = getTableConfig(botRuntimeDelegations).indexes.find(
      ({ config }) => config.name === INDEX
    )?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    const dialect = new PgDialect();
    const columns = config!.columns.map(column => {
      if (!is(column, SQL)) throw new Error('Expected a SQL expression column');
      return dialect.sqlToQuery(column).sql;
    });
    expect(columns).toEqual([
      "((automation_source ->> 'subject'::text))",
      "((automation_source ->> 'organizationId'::text))",
    ]);
    expect(config!.where).toBeDefined();
    expect(dialect.sqlToQuery(config!.where!).sql).toBe(
      '((revoked_at IS NULL) AND (automation_source IS NOT NULL))'
    );
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await expectConcurrentIndexMigration({
      idx: 124,
      tag: '0124_bot_runtime_delegations_automation_source_idx',
      statements: [STATEMENT],
    });
  });

  it('runs the index build outside a transaction with lifted timeouts, then records it', async () => {
    const migration = await loadIndexMigration(
      '0124_bot_runtime_delegations_automation_source_idx'
    );
    await expectConcurrentIndexRun(migration, [STATEMENT]);
  });

  it('skips an already-valid index on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await loadIndexMigration(
      '0124_bot_runtime_delegations_automation_source_idx'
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
      '0124_bot_runtime_delegations_automation_source_idx'
    );
    await expectConcurrentIndexBuildFailure(migration, [STATEMENT]);
  });
});
