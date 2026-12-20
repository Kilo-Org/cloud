import { is } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { IndexedColumn, PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import {
  expectConcurrentIndexBuildFailure,
  expectConcurrentIndexMigration,
  expectConcurrentIndexRun,
  fakeMigrationClient,
  loadIndexMigration,
} from '../migration-index-support';
import { liveBrowserSessionFeedEntriesQuery } from '../../src/bff/session-end';
import type { UtsDb } from '../../src/db/client';
import { browserSessions, refreshGrants } from '../../src/db/tables';

const BROWSER_INDEX = 'browser_sessions_account_revoked_idx';
const GRANT_INDEX = 'refresh_grants_account_revoked_status_idx';
const BROWSER_STATEMENT = `CREATE INDEX CONCURRENTLY "${BROWSER_INDEX}" ON "uts"."browser_sessions" USING btree ("account_id","revoked_at") WHERE (status = 'revoked'::uts.session_status);`;
const GRANT_STATEMENT = `CREATE INDEX CONCURRENTLY "${GRANT_INDEX}" ON "uts"."refresh_grants" USING btree ("account_id","client_id","revoked_at") WHERE (status = 'revoked'::uts.grant_status);`;
const BROWSER_QUALIFIED = `"uts"."${BROWSER_INDEX}"`;
const GRANT_QUALIFIED = `"uts"."${GRANT_INDEX}"`;

function indexColumns(table: PgTable, name: string) {
  const config = getTableConfig(table).indexes.find(({ config }) => config.name === name)?.config;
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
  return { columns, where: new PgDialect().sqlToQuery(config!.where!).sql };
}

describe('revoked browser sessions and kilo-web grants account indexes', () => {
  it('declares both partial account indexes with predicates matching the migration', () => {
    expect(indexColumns(browserSessions, BROWSER_INDEX)).toEqual({
      columns: [
        { name: 'account_id', option: 0 },
        { name: 'revoked_at', option: 0 },
      ],
      where: `(status = 'revoked'::uts.session_status)`,
    });
    expect(indexColumns(refreshGrants, GRANT_INDEX)).toEqual({
      columns: [
        { name: 'account_id', option: 0 },
        { name: 'client_id', option: 0 },
        { name: 'revoked_at', option: 0 },
      ],
      where: `(status = 'revoked'::uts.grant_status)`,
    });
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await expectConcurrentIndexMigration({
      idx: 141,
      tag: '0141_revoked_session_and_grant_account_indexes',
      statements: [BROWSER_STATEMENT, GRANT_STATEMENT],
    });
  });

  it('runs both index builds outside a transaction with lifted timeouts, then records it', async () => {
    const migration = await loadIndexMigration('0141_revoked_session_and_grant_account_indexes');
    await expectConcurrentIndexRun(migration, [BROWSER_STATEMENT, GRANT_STATEMENT]);
  });

  it('skips already-valid indexes on retry and drops INVALID ones before rebuilding', async () => {
    const migration = await loadIndexMigration('0141_revoked_session_and_grant_account_indexes');

    const validRun = fakeMigrationClient({ valid: true });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => query.text.trim() === BROWSER_STATEMENT)).toBe(false);
    expect(validRun.queries.some(query => query.text.trim() === GRANT_STATEMENT)).toBe(false);
    expect(
      validRun.queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS'))
    ).toBe(false);
    expect(validRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const invalidRun = fakeMigrationClient({ valid: false });
    await applyMigrations(invalidRun.client, [migration]);
    const browserDrop = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${BROWSER_QUALIFIED}`
    );
    const browserCreate = invalidRun.queries.findIndex(
      query => query.text.trim() === BROWSER_STATEMENT
    );
    const grantDrop = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${GRANT_QUALIFIED}`
    );
    const grantCreate = invalidRun.queries.findIndex(
      query => query.text.trim() === GRANT_STATEMENT
    );
    expect(browserDrop).toBeGreaterThan(-1);
    expect(grantDrop).toBeGreaterThan(-1);
    expect(browserCreate).toBeGreaterThan(browserDrop);
    expect(grantCreate).toBeGreaterThan(grantDrop);
    expect(invalidRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('resets session state and records nothing when an index build fails', async () => {
    const migration = await loadIndexMigration('0141_revoked_session_and_grant_account_indexes');
    await expectConcurrentIndexBuildFailure(migration, [BROWSER_STATEMENT, GRANT_STATEMENT]);
  });

  it('drives the live feed query from revoked sessions and grants into revocations_kind_subject_key', () => {
    const db = drizzle({ client: {} as pg.Client }) as unknown as UtsDb;
    const { sql: text, params } = liveBrowserSessionFeedEntriesQuery(
      db,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    ).toSQL();
    expect(text).toMatch(/with\s+"targets"\s+as/i);
    expect(text).toMatch(/union\s+all/i);
    expect(text.toLowerCase()).not.toContain('exists');
    expect(text).not.toMatch(/subject_id\s*~\s*/);
    expect(text).not.toContain('::uuid');
    expect(text).not.toMatch(/"(?:browser_sessions|refresh_grants)"\."revoked_at"/);
    expect(params).not.toContain(
      '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    );
  });
});
