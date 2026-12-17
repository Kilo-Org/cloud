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
import { secretCrudConfirmations } from '../../src/db/tables';

const BROWSER_INDEX = 'secret_crud_confirmations_browser_session_idx';
const ACCOUNT_INDEX = 'secret_crud_confirmations_account_idx';
const BROWSER_INDEX_QUALIFIED = `"uts"."${BROWSER_INDEX}"`;
const ACCOUNT_INDEX_QUALIFIED = `"uts"."${ACCOUNT_INDEX}"`;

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

async function migration0097(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0097_secret_crud_confirmations_fk_indexes.sql')
  );
  if (!migration) throw new Error('0097 migration is missing from the Drizzle manifest');
  return migration;
}

describe('secret_crud_confirmations foreign-key indexes', () => {
  it('declares both concurrent-migration indexes on the Drizzle table', () => {
    const indexes = new Map(
      getTableConfig(secretCrudConfirmations).indexes.map(({ config }) => [
        config.name,
        config.columns.map(column => (is(column, IndexedColumn) ? column.name : undefined)),
      ])
    );
    expect(indexes.get(BROWSER_INDEX)).toEqual(['browser_session_id']);
    expect(indexes.get(ACCOUNT_INDEX)).toEqual(['account_id']);
    expect(indexes.has('secret_crud_confirmations_expires_idx')).toBe(true);
  });

  it('publishes the migration as concurrent-index-only statements in the journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 97);
    expect(entry).toMatchObject({
      idx: 97,
      tag: '0097_secret_crud_confirmations_fk_indexes',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 96);
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const statements = (await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8'))
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(statement).toMatch(
        /^CREATE INDEX CONCURRENTLY "secret_crud_confirmations_(?:browser_session|account)_idx" /
      );
      expect(statement).toContain('ON "uts"."secret_crud_confirmations" USING btree');
    }
    expect(statements[0]).toContain('("browser_session_id")');
    expect(statements[1]).toContain('("account_id")');
  });

  it('buys the indexes outside a transaction, then records the migration', async () => {
    const migration = await migration0097();
    const { client, queries, applied } = fakeClient();

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const setRole = queries.findIndex(query => query.text === 'SET ROLE uts_owner');
    const statementTimeout = queries.findIndex(query => query.text === 'SET statement_timeout = 0');
    const lockTimeout = queries.findIndex(query => query.text === 'SET lock_timeout = 0');
    const creates = queries
      .map((query, index) => (query.text.startsWith('CREATE INDEX CONCURRENTLY') ? index : -1))
      .filter(index => index !== -1);
    const firstReset = queries.findIndex(query => query.text.startsWith('RESET '));
    const insert = queries.findIndex(query => query.text.startsWith('INSERT INTO uts_migrations'));
    expect(setRole).toBeGreaterThan(-1);
    expect(statementTimeout).toBeGreaterThan(setRole);
    expect(lockTimeout).toBeGreaterThan(statementTimeout);
    expect(creates).toHaveLength(2);
    expect(creates[0]).toBeGreaterThan(lockTimeout);
    expect(firstReset).toBeGreaterThan(creates[1]!);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(creates[1]!);
      expect(reset).toBeLessThan(insert);
    }
    expect(insert).toBeGreaterThan(firstReset);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('skips valid indexes and drops INVALID ones before rebuilding', async () => {
    const migration = await migration0097();
    const { client, queries, applied } = fakeClient({
      valid: { [BROWSER_INDEX_QUALIFIED]: false, [ACCOUNT_INDEX_QUALIFIED]: true },
    });

    await applyMigrations(client, [migration]);

    const drop = queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${BROWSER_INDEX_QUALIFIED}`
    );
    const creates = queries
      .map((query, index) => (query.text.startsWith('CREATE INDEX CONCURRENTLY') ? index : -1))
      .filter(index => index !== -1);
    expect(creates).toHaveLength(1);
    expect(queries[creates[0]!]?.text).toContain(BROWSER_INDEX);
    expect(drop).toBeGreaterThan(-1);
    expect(drop).toBeLessThan(creates[0]!);
    expect(
      queries.some(query =>
        query.text.includes(`DROP INDEX CONCURRENTLY IF EXISTS ${ACCOUNT_INDEX_QUALIFIED}`)
      )
    ).toBe(false);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('resets session state and records nothing when an index build fails', async () => {
    const migration = await migration0097();
    const { client, queries, applied } = fakeClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    const failedCreate = queries.findIndex(query =>
      query.text.startsWith('CREATE INDEX CONCURRENTLY')
    );
    const resets = queries
      .map((query, index) => (query.text.startsWith('RESET ') ? index : -1))
      .filter(index => index !== -1);
    expect(resets.length).toBeGreaterThanOrEqual(3);
    expect(resets.every(index => index > failedCreate)).toBe(true);
    expect(queries.some(query => query.text.startsWith('INSERT INTO uts_migrations'))).toBe(false);
    expect(applied).toEqual([]);
  });

  it('rejects migrations that mix concurrent indexes with other statements', async () => {
    const mixed: Migration = {
      name: 'drizzle/0098_mixed.sql',
      sql: `CREATE INDEX CONCURRENTLY "x_idx" ON "uts"."t" ("x");--> statement-breakpoint
ALTER TABLE "uts"."t" ADD COLUMN "y" integer;`,
      checksum: 'mixed',
    };
    const { client, queries } = fakeClient();

    await expect(applyMigrations(client, [mixed])).rejects.toThrow(
      'may not mix CREATE INDEX CONCURRENTLY with other statements'
    );
    expect(queries.some(query => query.text === 'SET ROLE uts_owner')).toBe(false);
  });

  it('parses ON ONLY targets and qualifies the index by the table schema', async () => {
    const only: Migration = {
      name: 'drizzle/0098_only.sql',
      sql: 'CREATE INDEX CONCURRENTLY "idx" ON ONLY "uts"."t" ("c");',
      checksum: 'only',
    };
    const { client, queries } = fakeClient({ valid: { '"uts"."idx"': false } });

    await applyMigrations(client, [only]);

    const validityLookups = queries.filter(query =>
      query.text.includes('FROM pg_catalog.pg_index')
    );
    expect(validityLookups.map(query => query.values)).toEqual([['"uts"."idx"']]);
    const drop = queries.findIndex(
      query => query.text === 'DROP INDEX CONCURRENTLY IF EXISTS "uts"."idx"'
    );
    const create = queries.findIndex(query => query.text === only.sql);
    expect(drop).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(drop);
  });

  it('parses ON ONLY targets without a separating space', async () => {
    const only: Migration = {
      name: 'drizzle/0098_only_nospace.sql',
      sql: 'CREATE INDEX CONCURRENTLY "idx" ON ONLY"uts"."t" ("c");',
      checksum: 'only_nospace',
    };
    const { client, queries } = fakeClient({ valid: { '"uts"."idx"': false } });

    await applyMigrations(client, [only]);

    const validityLookups = queries.filter(query =>
      query.text.includes('FROM pg_catalog.pg_index')
    );
    expect(validityLookups.map(query => query.values)).toEqual([['"uts"."idx"']]);
  });

  it('rejects table identifiers that continue past the concurrent index target', async () => {
    for (const statement of [
      'CREATE INDEX CONCURRENTLY "idx" ON "uts"."t"extra ("c");',
      'CREATE INDEX CONCURRENTLY "idx" ON ONLY "uts"."t"extra ("c");',
      'CREATE INDEX CONCURRENTLY "idx" ON ONLY "db"."uts"."t" ("c");',
    ]) {
      const invalid: Migration = {
        name: 'drizzle/0098_target.sql',
        sql: statement,
        checksum: 'target',
      };
      const { client, queries } = fakeClient();

      await expect(applyMigrations(client, [invalid])).rejects.toThrow(
        'Invalid CREATE INDEX CONCURRENTLY statement'
      );
      expect(queries.some(query => query.text.startsWith('CREATE INDEX CONCURRENTLY'))).toBe(false);
    }
  });

  it('still rejects transaction control in Drizzle migrations', async () => {
    const controlling: Migration = {
      name: 'drizzle/0098_transaction.sql',
      sql: `SELECT 1;--> statement-breakpoint
COMMIT;`,
      checksum: 'commit',
    };
    const { client } = fakeClient();

    await expect(applyMigrations(client, [controlling])).rejects.toThrow(
      'may not control transactions'
    );
  });
});
