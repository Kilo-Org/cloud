import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { is } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { IndexedColumn, PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  DRIZZLE_DIR,
  applyMigrations,
  loadMigrations,
  type Migration,
} from '../../scripts/migrator';
import { liveBrowserSessionFeedEntriesQuery } from '../../src/bff/session-end';
import type { UtsDb } from '../../src/db/client';
import { browserSessions, refreshGrants } from '../../src/db/tables';

const BROWSER_INDEX = 'browser_sessions_account_revoked_idx';
const GRANT_INDEX = 'refresh_grants_account_revoked_status_idx';
const BROWSER_STATEMENT = `CREATE INDEX CONCURRENTLY "${BROWSER_INDEX}" ON "uts"."browser_sessions" USING btree ("account_id","revoked_at") WHERE (status = 'revoked'::uts.session_status);`;
const GRANT_STATEMENT = `CREATE INDEX CONCURRENTLY "${GRANT_INDEX}" ON "uts"."refresh_grants" USING btree ("account_id","client_id","revoked_at") WHERE (status = 'revoked'::uts.grant_status);`;
const BROWSER_QUALIFIED = `"uts"."${BROWSER_INDEX}"`;
const GRANT_QUALIFIED = `"uts"."${GRANT_INDEX}"`;

type RecordedQuery = { text: string; values?: unknown[] };

function fakeClient(options: { valid?: boolean; failOnCreate?: boolean } = {}): {
  client: pg.Client;
  queries: RecordedQuery[];
  applied: { name: string; checksum: string }[];
} {
  const queries: RecordedQuery[] = [];
  const applied: { name: string; checksum: string }[] = [];
  const query = async (
    config: string | { text: string; values?: unknown[] },
    values?: unknown[]
  ) => {
    const text = typeof config === 'string' ? config : config.text;
    const params = typeof config === 'string' ? values : config.values;
    queries.push({ text, values: params });
    if (text.includes("to_regclass('uts_migrations.applied')")) {
      return { rows: [{ present: true }] };
    }
    if (text.startsWith('SELECT name, checksum FROM uts_migrations.applied')) {
      return { rows: applied.map(row => ({ ...row })) };
    }
    if (text.includes('FROM pg_catalog.pg_index')) {
      const value = options.valid;
      return { rows: value === undefined ? [] : [{ valid: value }] };
    }
    if (text.startsWith('INSERT INTO uts_migrations.applied')) {
      applied.push({ name: params?.[0] as string, checksum: params?.[1] as string });
      return { rows: [] };
    }
    if (options.failOnCreate && text.startsWith('CREATE INDEX CONCURRENTLY')) {
      throw new Error('interrupted index build');
    }
    return { rows: [] };
  };
  return { client: { query } as unknown as pg.Client, queries, applied };
}

async function migration0141(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0141_revoked_session_and_grant_account_indexes.sql')
  );
  if (!migration) throw new Error('0141 migration is missing from the Drizzle manifest');
  return migration;
}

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
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 141);
    expect(entry).toMatchObject({
      idx: 141,
      version: '7',
      tag: '0141_revoked_session_and_grant_account_indexes',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 140);
    expect(previous).toBeDefined();
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8');
    expect(sql.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual([
      BROWSER_STATEMENT,
      GRANT_STATEMENT,
    ]);
    const migration = await migration0141();
    expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('runs both index builds outside a transaction with lifted timeouts, then records it', async () => {
    const migration = await migration0141();
    const { client, queries, applied } = fakeClient();

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const setRole = queries.findIndex(query => query.text === 'SET ROLE uts_owner');
    const statementTimeout = queries.findIndex(query => query.text === 'SET statement_timeout = 0');
    const lockTimeout = queries.findIndex(query => query.text === 'SET lock_timeout = 0');
    const browserCreate = queries.findIndex(query => query.text.trim() === BROWSER_STATEMENT);
    const grantCreate = queries.findIndex(query => query.text.trim() === GRANT_STATEMENT);
    const insert = queries.findIndex(query => query.text.startsWith('INSERT INTO uts_migrations'));
    expect(browserCreate).toBeGreaterThan(lockTimeout);
    expect(grantCreate).toBeGreaterThan(browserCreate);
    expect(lockTimeout).toBeGreaterThan(statementTimeout);
    expect(statementTimeout).toBeGreaterThan(setRole);
    expect(setRole).toBeGreaterThan(-1);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(grantCreate);
      expect(reset).toBeLessThan(insert);
    }
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('skips already-valid indexes on retry and drops INVALID ones before rebuilding', async () => {
    const migration = await migration0141();

    const validRun = fakeClient({ valid: true });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => query.text.trim() === BROWSER_STATEMENT)).toBe(false);
    expect(validRun.queries.some(query => query.text.trim() === GRANT_STATEMENT)).toBe(false);
    expect(
      validRun.queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS'))
    ).toBe(false);
    expect(validRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const invalidRun = fakeClient({ valid: false });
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
    const migration = await migration0141();
    const { client, queries, applied } = fakeClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    const failedCreate = queries.findIndex(query => query.text.trim() === BROWSER_STATEMENT);
    expect(failedCreate).toBeGreaterThan(-1);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(failedCreate);
    }
    expect(queries.some(query => query.text.startsWith('INSERT INTO uts_migrations'))).toBe(false);
    expect(applied).toEqual([]);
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
    expect(text).toMatch(
      /floor\(extract\(epoch FROM (?:"uts"\.)?"revocations"\."revoked_before"\) \* 1000\)::float8/i
    );
    expect(text).toMatch(
      /floor\(extract\(epoch FROM (?:"uts"\.)?"revocations"\."feed_expires_at"\) \* 1000\)::float8/i
    );
    expect(text).toMatch(/revocations\.feed_expires_at > now\(\)/i);
    expect(params).not.toContain(
      '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    );
  });
});
