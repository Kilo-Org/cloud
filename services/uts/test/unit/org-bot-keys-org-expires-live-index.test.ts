import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  DRIZZLE_DIR,
  applyMigrations,
  loadMigrations,
  type Migration,
} from '../../scripts/migrator';
import { orgBotKeys } from '../../src/db/tables';

const INDEX = 'org_bot_keys_org_expires_live_idx';
const PREDICATE = `(status <> 'revoked'::uts.bot_key_status)`;
const CREATE_STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."org_bot_keys" USING btree ("org_id","expires_at") WHERE ${PREDICATE};`;
const STATEMENTS = [CREATE_STATEMENT];
const QUALIFIED = `"uts"."${INDEX}"`;

type RecordedQuery = { text: string; values?: unknown[] };

function fakeClient(
  options: { valid?: Record<string, boolean | undefined>; failOnCreate?: boolean } = {}
): {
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
      const value = options.valid?.[params?.[0] as string];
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

async function migration0136(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0136_org_bot_keys_org_expires_live_idx.sql')
  );
  if (!migration) throw new Error('0136 migration is missing from the Drizzle manifest');
  return migration;
}

describe('org_bot_keys (org_id, expires_at) live partial index', () => {
  it('declares the partial composite index alongside the existing indexes', () => {
    const indexes = getTableConfig(orgBotKeys).indexes;
    expect(indexes.map(({ config }) => config.name).sort()).toEqual([
      'org_bot_keys_active_creator_idx',
      'org_bot_keys_bot_user_live_idx',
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
    expect(columns).toEqual(['org_id', 'expires_at']);
    expect(config!.where).toBeDefined();
    expect(dialect.sqlToQuery(config!.where!).sql).toBe(PREDICATE);
    for (const retained of ['org_bot_keys_creator_org_idx', 'org_bot_keys_org_created_idx']) {
      expect(indexes.some(({ config }) => config.name === retained)).toBe(true);
    }
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 136);
    expect(entry).toMatchObject({
      idx: 136,
      version: '7',
      tag: '0136_org_bot_keys_org_expires_live_idx',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 135);
    expect(previous).toBeDefined();
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8');
    expect(sql.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual(
      STATEMENTS
    );
    const migration = await migration0136();
    expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('builds the index outside a transaction with lifted timeouts', async () => {
    const migration = await migration0136();
    const { client, queries, applied } = fakeClient({ valid: { [QUALIFIED]: undefined } });

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const setRole = queries.findIndex(query => query.text === 'SET ROLE uts_owner');
    const statementTimeout = queries.findIndex(query => query.text === 'SET statement_timeout = 0');
    const lockTimeout = queries.findIndex(query => query.text === 'SET lock_timeout = 0');
    const create = queries.findIndex(query => query.text.trim() === CREATE_STATEMENT);
    const insert = queries.findIndex(query => query.text.startsWith('INSERT INTO uts_migrations'));
    expect(create).toBeGreaterThan(lockTimeout);
    expect(lockTimeout).toBeGreaterThan(statementTimeout);
    expect(statementTimeout).toBeGreaterThan(setRole);
    expect(setRole).toBeGreaterThan(-1);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(create);
      expect(reset).toBeLessThan(insert);
    }
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('recovers an INVALID index and leaves an already-valid one alone', async () => {
    const migration = await migration0136();

    const validRun = fakeClient({ valid: { [QUALIFIED]: true } });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => query.text.trim() === CREATE_STATEMENT)).toBe(false);
    expect(
      validRun.queries.some(
        query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED}`
      )
    ).toBe(false);

    const invalidRun = fakeClient({ valid: { [QUALIFIED]: false } });
    await applyMigrations(invalidRun.client, [migration]);
    const dropInvalid = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED}`
    );
    const create = invalidRun.queries.findIndex(query => query.text.trim() === CREATE_STATEMENT);
    expect(dropInvalid).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(dropInvalid);
  });

  it('records nothing when the index build fails', async () => {
    const migration = await migration0136();
    const { client, queries, applied } = fakeClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    const failedCreate = queries.findIndex(query => query.text.trim() === CREATE_STATEMENT);
    expect(failedCreate).toBeGreaterThan(-1);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(failedCreate);
    }
    expect(queries.some(query => query.text.startsWith('INSERT INTO uts_migrations'))).toBe(false);
    expect(applied).toEqual([]);
  });
});
