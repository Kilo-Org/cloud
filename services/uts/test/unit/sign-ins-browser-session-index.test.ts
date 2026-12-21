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
import { signIns } from '../../src/db/tables';

const INDEX = 'sign_ins_browser_session_idx';
const INDEX_QUALIFIED = `"uts"."${INDEX}"`;
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."sign_ins" USING btree ("browser_session_id") WHERE (browser_session_id IS NOT NULL);`;
const isBuild = (text: string) => text.trim() === STATEMENT;

type RecordedQuery = { text: string; values?: unknown[] };

function fakeClient(options: { valid?: Record<string, boolean>; failOnCreate?: boolean } = {}): {
  client: pg.Client;
  queries: RecordedQuery[];
  applied: { name: string; checksum: string }[];
} {
  const queries: RecordedQuery[] = [];
  const applied: { name: string; checksum: string }[] = [];
  const valid = new Map(Object.entries(options.valid ?? {}));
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
      const key = params?.[0] as string;
      const value = valid.get(key);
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

async function migration0098(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0098_sign_ins_browser_session_idx.sql')
  );
  if (!migration) throw new Error('0098 migration is missing from the Drizzle manifest');
  return migration;
}

describe('sign_ins browser_session_id index', () => {
  it('declares the partial btree index on the Drizzle table', () => {
    const config = getTableConfig(signIns).indexes.find(
      ({ config }) => config.name === INDEX
    )?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    expect(
      config!.columns.map(column => (is(column, IndexedColumn) ? column.name : undefined))
    ).toEqual(['browser_session_id']);
    expect(config!.where).toBeDefined();
    const predicate = new PgDialect().sqlToQuery(config!.where!).sql;
    expect(predicate).toBe('(browser_session_id IS NOT NULL)');
  });

  it('ships a single concurrent-index-only migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 98);
    expect(entry).toMatchObject({
      idx: 98,
      version: '7',
      tag: '0098_sign_ins_browser_session_idx',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 97);
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = (await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8')).trim();
    expect(sql).toBe(STATEMENT);
    const manifest = await loadMigrations();
    const migration = manifest.find(({ name }) =>
      name.startsWith('drizzle/0098_sign_ins_browser_session_idx.sql')
    );
    expect(migration).toBeDefined();
    expect(migration!.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('runs the index build outside a transaction with lifted timeouts, then records it', async () => {
    const migration = await migration0098();
    const { client, queries, applied } = fakeClient();

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const setRole = queries.findIndex(query => query.text === 'SET ROLE uts_owner');
    const statementTimeout = queries.findIndex(query => query.text === 'SET statement_timeout = 0');
    const lockTimeout = queries.findIndex(query => query.text === 'SET lock_timeout = 0');
    const create = queries.findIndex(query => isBuild(query.text));
    const insert = queries.findIndex(query => query.text.startsWith('INSERT INTO uts_migrations'));
    expect(setRole).toBeGreaterThan(-1);
    expect(statementTimeout).toBeGreaterThan(setRole);
    expect(lockTimeout).toBeGreaterThan(statementTimeout);
    expect(create).toBeGreaterThan(lockTimeout);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(create);
      expect(reset).toBeLessThan(insert);
    }
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('skips an already-valid index on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await migration0098();

    const validRun = fakeClient({ valid: { [INDEX_QUALIFIED]: true } });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => isBuild(query.text))).toBe(false);
    expect(
      validRun.queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS'))
    ).toBe(false);
    expect(validRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const invalidRun = fakeClient({ valid: { [INDEX_QUALIFIED]: false } });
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
    const migration = await migration0098();
    const { client, queries, applied } = fakeClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    const failedCreate = queries.findIndex(query => isBuild(query.text));
    expect(failedCreate).toBeGreaterThan(-1);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(failedCreate);
    }
    expect(queries.some(query => query.text.startsWith('INSERT INTO uts_migrations'))).toBe(false);
    expect(applied).toEqual([]);
  });
});
