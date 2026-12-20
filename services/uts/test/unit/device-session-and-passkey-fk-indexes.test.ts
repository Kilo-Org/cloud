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
import { gatePasses, signIns, stepUps } from '../../src/db/tables';

const INDEXES = [
  {
    table: gatePasses,
    name: 'gate_passes_device_session_idx',
    column: 'device_session_id',
    partial: true,
    statement:
      'CREATE INDEX CONCURRENTLY "gate_passes_device_session_idx" ON "uts"."gate_passes" USING btree ("device_session_id") WHERE (device_session_id IS NOT NULL);',
  },
  {
    table: stepUps,
    name: 'step_ups_device_session_idx',
    column: 'device_session_id',
    partial: true,
    statement:
      'CREATE INDEX CONCURRENTLY "step_ups_device_session_idx" ON "uts"."step_ups" USING btree ("device_session_id") WHERE (device_session_id IS NOT NULL);',
  },
  {
    table: stepUps,
    name: 'step_ups_passkey_credential_idx',
    column: 'passkey_credential_id',
    partial: false,
    statement:
      'CREATE INDEX CONCURRENTLY "step_ups_passkey_credential_idx" ON "uts"."step_ups" USING btree ("passkey_credential_id");',
  },
  {
    table: signIns,
    name: 'sign_ins_device_session_idx',
    column: 'device_session_id',
    partial: true,
    statement:
      'CREATE INDEX CONCURRENTLY "sign_ins_device_session_idx" ON "uts"."sign_ins" USING btree ("device_session_id") WHERE (device_session_id IS NOT NULL);',
  },
] as const;

type RecordedQuery = { text: string; values?: unknown[] };

function qualified(name: string): string {
  return `"uts"."${name}"`;
}

function validMap(
  valid: (name: string) => boolean | undefined
): Record<string, boolean | undefined> {
  return Object.fromEntries(INDEXES.map(({ name }) => [qualified(name), valid(name)]));
}

function firstQuery(queries: readonly RecordedQuery[], prefix: string): number {
  return queries.findIndex(query => query.text.startsWith(prefix));
}

function hasQuery(queries: readonly RecordedQuery[], prefix: string): boolean {
  return queries.some(query => query.text.startsWith(prefix));
}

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

async function migration0142(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0142_device_session_and_passkey_fk_indexes.sql')
  );
  if (!migration) throw new Error('0142 migration is missing from the Drizzle manifest');
  return migration;
}

describe('device_session and passkey_credential FK indexes', () => {
  it('declares each non-unique btree FK index on its table', () => {
    for (const expected of INDEXES) {
      const config = getTableConfig(expected.table);
      const index = config.indexes.find(({ config: c }) => c.name === expected.name);
      expect(index, expected.name).toBeDefined();
      const indexConfig = index!.config;
      expect(indexConfig.unique).toBe(false);
      expect(indexConfig.method).toBe('btree');
      const columns = indexConfig.columns.map(column => {
        if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
        return column.name;
      });
      expect(columns).toEqual([expected.column]);
      if (expected.partial) {
        expect(indexConfig.where).toBeDefined();
      } else {
        expect(indexConfig.where).toBeUndefined();
      }
    }
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 142);
    expect(entry).toMatchObject({
      idx: 142,
      version: '7',
      tag: '0142_device_session_and_passkey_fk_indexes',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 141);
    expect(previous).toBeDefined();
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8');
    expect(sql.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual(
      INDEXES.map(({ statement }) => statement)
    );
    const migration = await migration0142();
    expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('builds every index outside a transaction with lifted timeouts', async () => {
    const migration = await migration0142();
    const { client, queries, applied } = fakeClient({ valid: validMap(() => undefined) });

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const setRole = queries.findIndex(query => query.text === 'SET ROLE uts_owner');
    const statementTimeout = queries.findIndex(query => query.text === 'SET statement_timeout = 0');
    const lockTimeout = queries.findIndex(query => query.text === 'SET lock_timeout = 0');
    const lastCreate = Math.max(
      ...INDEXES.map(expected =>
        queries.findIndex(query => query.text.trim() === expected.statement)
      )
    );
    const insert = queries.findIndex(query => query.text.startsWith('INSERT INTO uts_migrations'));
    expect(setRole).toBeGreaterThan(-1);
    expect(statementTimeout).toBeGreaterThan(setRole);
    expect(lockTimeout).toBeGreaterThan(statementTimeout);
    expect(lastCreate).toBeGreaterThan(lockTimeout);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(lastCreate);
      expect(reset).toBeLessThan(insert);
    }
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('recovers an INVALID index and leaves an already-valid one alone', async () => {
    const migration = await migration0142();

    const validRun = fakeClient({ valid: validMap(() => true) });
    await applyMigrations(validRun.client, [migration]);
    expect(hasQuery(validRun.queries, 'CREATE INDEX CONCURRENTLY')).toBe(false);
    expect(hasQuery(validRun.queries, 'DROP INDEX CONCURRENTLY')).toBe(false);

    const invalidRun = fakeClient({
      valid: validMap(name => name !== 'step_ups_passkey_credential_idx'),
    });
    await applyMigrations(invalidRun.client, [migration]);
    const dropInvalid = invalidRun.queries.findIndex(
      query =>
        query.text === 'DROP INDEX CONCURRENTLY IF EXISTS "uts"."step_ups_passkey_credential_idx"'
    );
    const create = invalidRun.queries.findIndex(
      query => query.text.trim() === INDEXES[2].statement
    );
    expect(dropInvalid).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(dropInvalid);
  });

  it('records nothing when an index build fails', async () => {
    const migration = await migration0142();
    const { client, queries, applied } = fakeClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    const failedCreate = firstQuery(queries, 'CREATE INDEX CONCURRENTLY');
    expect(failedCreate).toBeGreaterThan(-1);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(failedCreate);
    }
    expect(queries.some(query => query.text.startsWith('INSERT INTO uts_migrations'))).toBe(false);
    expect(applied).toEqual([]);
  });
});
