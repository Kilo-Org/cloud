import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { is } from 'drizzle-orm';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  DRIZZLE_DIR,
  applyMigrations,
  loadMigrations,
  type Migration,
} from '../../scripts/migrator';
import { IdentityStore } from '../../src/db/client';
import { networkEmailStartAttestations } from '../../src/db/tables';
import { maintainProviderSignInRows } from '../../src/signin/providers/maintenance';

const INDEX = 'network_email_start_attestations_day_window_idx';
const WINDOW_INDEX = 'network_email_start_attestations_window_idx';
const TAG = '0118_network_email_start_attestations_day_window_idx';
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."network_email_start_attestations" USING btree ("day_started_at","window_started_at");`;
const QUALIFIED = `"uts"."${INDEX}"`;
const BATCH = 5000;

type RecordedQuery = { text: string; values?: unknown[]; queryMode?: string };

function indexConfig(name: string) {
  const config = getTableConfig(networkEmailStartAttestations).indexes.find(
    ({ config }) => config.name === name
  )?.config;
  expect(config, name).toBeDefined();
  return config!;
}

function columns(config: ReturnType<typeof indexConfig>) {
  return config.columns.map(column => {
    if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
    return {
      name: column.name,
      option:
        (column.indexConfig.order === 'desc' ? 1 : 0) +
        (column.indexConfig.nulls === 'first' ? 2 : 0),
    };
  });
}

function providerStore(options: { failOn?: RegExp } = {}) {
  const queries: RecordedQuery[] = [];
  const client = {
    query: async (
      config: string | { text: string; values?: unknown[]; queryMode?: string },
      maybeValues?: unknown[]
    ) => {
      const text = typeof config === 'string' ? config : config.text;
      const values = maybeValues ?? (typeof config === 'string' ? undefined : config.values);
      queries.push({ text, values });
      if (/^\s*BEGIN\b/i.test(text)) {
        return { rows: [], fields: [], rowCount: 0, command: 'BEGIN' };
      }
      if (text === 'COMMIT' || text === 'ROLLBACK') {
        return { rows: [], fields: [], rowCount: 0, command: text };
      }
      if (options.failOn?.test(text)) throw new Error('delete failed');
      if (/^\s*DELETE\b/i.test(text)) {
        return { rows: [], fields: [], rowCount: 1, command: 'DELETE' };
      }
      return { rows: [], fields: [], rowCount: 0, command: 'SELECT' };
    },
  };
  return { queries, store: new IdentityStore(client as unknown as pg.Client) };
}

function fakeClient(options: { valid?: Record<string, boolean> } = {}) {
  const queries: RecordedQuery[] = [];
  const applied: { name: string; checksum: string }[] = [];
  const valid = new Map(Object.entries(options.valid ?? {}));
  const query = async (
    config: string | { text: string; values?: unknown[]; queryMode?: string },
    values?: unknown[]
  ) => {
    const text = typeof config === 'string' ? config : config.text;
    const params = typeof config === 'string' ? values : config.values;
    const queryMode = typeof config === 'string' ? undefined : config.queryMode;
    queries.push({ text, values: params, queryMode });
    if (text.includes("to_regclass('uts_migrations.applied')")) {
      return { rows: [{ present: true }] };
    }
    if (text.startsWith('SELECT name, checksum FROM uts_migrations.applied')) {
      return { rows: applied.map(row => ({ ...row })) };
    }
    if (text.includes('FROM pg_catalog.pg_index')) {
      const value = valid.get(params?.[0] as string);
      return { rows: value === undefined ? [] : [{ valid: value }] };
    }
    if (text.startsWith('INSERT INTO uts_migrations.applied')) {
      applied.push({ name: params?.[0] as string, checksum: params?.[1] as string });
      return { rows: [] };
    }
    return { rows: [] };
  };
  return { client: { query } as unknown as pg.Client, queries, applied };
}

async function migration0118(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) => name.startsWith(`drizzle/${TAG}.sql`));
  if (!migration) throw new Error(`${TAG} is missing from the Drizzle manifest`);
  return migration;
}

describe('provider sign-in maintenance', () => {
  it('declares the composite day/window index and keeps the window index', () => {
    const config = indexConfig(INDEX);
    expect(config.unique).toBe(false);
    expect(config.method).toBe('btree');
    expect(columns(config)).toEqual([
      { name: 'day_started_at', option: 0 },
      { name: 'window_started_at', option: 0 },
    ]);
    expect(config.where).toBeUndefined();
    expect(columns(indexConfig(WINDOW_INDEX))).toEqual([{ name: 'window_started_at', option: 0 }]);
  });

  it('ships the concurrent-index-only migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 118);
    expect(entry).toMatchObject({
      idx: 118,
      version: '7',
      tag: TAG,
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 117);
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8');
    expect(sql.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual([
      STATEMENT,
    ]);
    const migration = await migration0118();
    expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('runs the index build outside a transaction and cleans up an INVALID index on retry', async () => {
    const migration = await migration0118();
    const fresh = fakeClient();
    await applyMigrations(fresh.client, [migration]);
    expect(fresh.queries.some(query => query.text === 'BEGIN')).toBe(false);
    const setRole = fresh.queries.findIndex(query => query.text === 'SET ROLE uts_owner');
    const statementTimeout = fresh.queries.findIndex(
      query => query.text === 'SET statement_timeout = 0'
    );
    const lockTimeout = fresh.queries.findIndex(query => query.text === 'SET lock_timeout = 0');
    const create = fresh.queries.findIndex(query => query.text.trim() === STATEMENT);
    const insert = fresh.queries.findIndex(query =>
      query.text.startsWith('INSERT INTO uts_migrations.applied')
    );
    expect(setRole).toBeGreaterThan(-1);
    expect(statementTimeout).toBeGreaterThan(setRole);
    expect(lockTimeout).toBeGreaterThan(statementTimeout);
    expect(create).toBeGreaterThan(lockTimeout);
    expect(fresh.queries[create]?.queryMode).toBe('extended');
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = fresh.queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(create);
      expect(reset).toBeLessThan(insert);
    }
    expect(fresh.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const valid = fakeClient({ valid: { [QUALIFIED]: true } });
    await applyMigrations(valid.client, [migration]);
    expect(valid.queries.some(query => query.text.trim() === STATEMENT)).toBe(false);
    expect(
      valid.queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS'))
    ).toBe(false);

    const invalid = fakeClient({ valid: { [QUALIFIED]: false } });
    await applyMigrations(invalid.client, [migration]);
    const drop = invalid.queries.findIndex(query =>
      query.text.startsWith(`DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED}`)
    );
    const rebuild = invalid.queries.findIndex(query => query.text.trim() === STATEMENT);
    expect(drop).toBeGreaterThan(-1);
    expect(rebuild).toBeGreaterThan(drop);
  });

  it('deletes each of the ten tables in its own transaction with a bounded SKIP LOCKED selection', async () => {
    const { queries, store } = providerStore();
    const steps = await maintainProviderSignInRows(store);
    expect(steps).toEqual(
      [
        'sign_in_flows',
        'sign_in_emails',
        'email_code_limits',
        'network_email_code_failures',
        'network_email_sign_in_starts',
        'network_email_start_attestations',
        'email_start_play_decode_budget',
        'play_decode_budget',
        'sign_in_pending_signups',
        'sign_in_signup_ja4',
      ].map(kind => ({ kind, deleted: 1 }))
    );

    const begins = queries.filter(query => /^\s*BEGIN\b/i.test(query.text));
    const commits = queries.filter(query => query.text === 'COMMIT');
    const deletions = queries.filter(query => /^\s*DELETE\b/i.test(query.text));
    expect(begins).toHaveLength(10);
    expect(commits).toHaveLength(10);
    expect(deletions).toHaveLength(10);
    for (const deletion of deletions) {
      expect(deletion.text).toMatch(/for\s+update\s+skip\s+locked/i);
      expect(deletion.text).toMatch(/limit\s+(?:\$\d+|\d+)\s+for\s+update\s+skip\s+locked/i);
      expect(deletion.values).toContain(BATCH);
    }

    const transactionDeletes = queries.reduce<string[][]>((groups, query) => {
      if (/^\s*BEGIN\b/i.test(query.text)) groups.push([]);
      else if (/^\s*DELETE\b/i.test(query.text)) groups[groups.length - 1]!.push(query.text);
      return groups;
    }, []);
    expect(transactionDeletes).toHaveLength(10);
    expect(transactionDeletes.every(group => group.length === 1)).toBe(true);
  });

  it('commits earlier table deletes when a later table delete fails', async () => {
    const { queries, store } = providerStore({ failOn: /email_code_limits/ });
    await expect(maintainProviderSignInRows(store)).rejects.toBeDefined();

    const flowDelete = queries.findIndex(
      query => /sign_in_flows/.test(query.text) && /^\s*DELETE/i.test(query.text)
    );
    const failureBegin = queries.findIndex(
      (query, index) => index > flowDelete && /^\s*BEGIN\b/i.test(query.text)
    );
    const flowCommit = queries.findIndex(
      (query, index) => index > flowDelete && index < failureBegin && query.text === 'COMMIT'
    );
    expect(flowDelete).toBeGreaterThan(-1);
    expect(flowCommit).toBeGreaterThan(flowDelete);
    expect(failureBegin).toBeGreaterThan(flowCommit);
    expect(queries.some(query => query.text === 'ROLLBACK')).toBe(true);
    const lastBegin = queries.reduce(
      (found, query, index) => (/^\s*BEGIN\b/i.test(query.text) ? index : found),
      -1
    );
    expect(
      queries
        .slice(lastBegin)
        .some(query => /^\s*DELETE\b/i.test(query.text) && !/email_code_limits/.test(query.text))
    ).toBe(false);
  });
});
