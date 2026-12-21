import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { is } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  DRIZZLE_DIR,
  applyMigrations,
  loadMigrations,
  type Migration,
} from '../../scripts/migrator';
import { maintainRows } from '../../src/audit/outbox';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { networkEmailStartAttestations } from '../../src/db/tables';
import { maintainProviderSignInRows } from '../../src/signin/providers/maintenance';

const INDEX = 'network_email_start_attestations_day_window_idx';
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."network_email_start_attestations" USING btree ("day_started_at","window_started_at");`;
const QUALIFIED = `"uts"."${INDEX}"`;
const KINDS = [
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
];

type RecordedQuery = { text: string; values?: unknown[] };

function fakeMigrationClient(options: { valid?: boolean; failOnCreate?: boolean } = {}): {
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

async function migration0132(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0132_network_email_start_attestations_day_window_idx.sql')
  );
  if (!migration) throw new Error('0132 migration is missing from the Drizzle manifest');
  return migration;
}

function fakeMaintenanceStore(options: { failOnTransaction?: number } = {}) {
  const queries: string[] = [];
  const transactions: string[][] = [];
  let committed = 0;
  const client = {
    query: async (config: string | { text: string; values?: unknown[] }) => {
      const text = typeof config === 'string' ? config : config.text;
      queries.push(text);
      return { rows: [], fields: [], command: 'DELETE', rowCount: 1, oid: 0 };
    },
  };
  const db = drizzle({ client: client as unknown as pg.Client }) as unknown as UtsDb;
  const store = {
    async transaction<Result>(work: (tx: UtsDb) => PromiseLike<Result>): Promise<Result> {
      const index = transactions.length + 1;
      const start = queries.length;
      transactions.push([]);
      try {
        const result = await work(db);
        transactions[index - 1] = queries.slice(start);
        if (options.failOnTransaction === index) throw new Error('simulated table failure');
        committed++;
        return result;
      } catch (error) {
        transactions[index - 1] = queries.slice(start);
        throw error;
      }
    },
  };
  return { store: store as unknown as IdentityStore, transactions, committed: () => committed };
}

describe('provider sign-in maintenance', () => {
  it('declares the composite day/window index and keeps the window index', () => {
    const indexes = getTableConfig(networkEmailStartAttestations).indexes;
    const config = indexes.find(({ config }) => config.name === INDEX)?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    const columns = config!.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    });
    expect(columns).toEqual(['day_started_at', 'window_started_at']);
    expect(
      indexes.some(({ config }) => config.name === 'network_email_start_attestations_window_idx')
    ).toBe(true);
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 132);
    expect(entry).toMatchObject({
      idx: 132,
      version: '7',
      tag: '0132_network_email_start_attestations_day_window_idx',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 131);
    expect(previous).toBeDefined();
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8');
    expect(sql.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual([
      STATEMENT,
    ]);
    const migration = await migration0132();
    expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('runs the index build concurrently outside a transaction and recovers an INVALID index', async () => {
    const migration = await migration0132();
    const { client, queries, applied } = fakeMigrationClient();

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const create = queries.findIndex(query => query.text.trim() === STATEMENT);
    const insert = queries.findIndex(query => query.text.startsWith('INSERT INTO uts_migrations'));
    expect(create).toBeGreaterThan(-1);
    expect(create).toBeLessThan(insert);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const validRun = fakeMigrationClient({ valid: true });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => query.text.trim() === STATEMENT)).toBe(false);

    const invalidRun = fakeMigrationClient({ valid: false });
    await applyMigrations(invalidRun.client, [migration]);
    const drop = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED}`
    );
    const rebuild = invalidRun.queries.findIndex(query => query.text.trim() === STATEMENT);
    expect(drop).toBeGreaterThan(-1);
    expect(rebuild).toBeGreaterThan(drop);
  });

  it('runs every table delete in its own transaction and locks batch subqueries with SKIP LOCKED', async () => {
    const { store, transactions } = fakeMaintenanceStore();

    const rows = await maintainProviderSignInRows(store);

    expect(rows).toEqual(KINDS.map(kind => ({ kind, deleted: 1 })));
    expect(transactions).toHaveLength(10);
    for (const [index, queriesInTransaction] of transactions.entries()) {
      expect(queriesInTransaction).toHaveLength(1);
      const sql = queriesInTransaction[0]!.toLowerCase();
      expect(sql.startsWith('delete from "uts".')).toBe(true);
      if (KINDS[index] !== 'email_start_play_decode_budget') {
        expect(sql).toContain('for update skip locked');
      }
    }
    // Pruning reads the same window definitions as the counter writers.
    for (const index of [2, 3, 4, 5]) {
      expect(transactions[index]![0]).toContain("interval '1 hour'");
    }
    expect(transactions[2]![0]).toContain("interval '1 day'");
    expect(transactions[5]![0]).toContain("interval '24 hours'");
  });

  it('commits earlier tables before a later table fails', async () => {
    const { store, transactions, committed } = fakeMaintenanceStore({ failOnTransaction: 4 });

    await expect(maintainProviderSignInRows(store)).rejects.toThrow('simulated table failure');

    expect(transactions).toHaveLength(4);
    expect(committed()).toBe(3);
  });

  it('routes provider sign-in maintenance directly without an outer transaction', async () => {
    const { store, transactions } = fakeMaintenanceStore();

    const rows = await maintainRows(store, 'provider_sign_in_rows');

    expect(rows.map(row => row.kind)).toEqual(KINDS);
    expect(transactions).toHaveLength(10);
  });
});
