import { is } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import {
  expectConcurrentIndexMigration,
  expectConcurrentIndexRun,
  fakeMigrationClient,
  loadIndexMigration,
} from '../migration-index-support';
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
    await expectConcurrentIndexMigration({
      idx: 132,
      tag: '0132_network_email_start_attestations_day_window_idx',
      statements: [STATEMENT],
    });
  });

  it('runs the index build concurrently outside a transaction and recovers an INVALID index', async () => {
    const migration = await loadIndexMigration(
      '0132_network_email_start_attestations_day_window_idx'
    );
    await expectConcurrentIndexRun(migration, [STATEMENT]);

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
