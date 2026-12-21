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
import { thirdPartyGrantFamilies } from '../../src/db/tables';

const EXPIRES = 'third_party_grant_families_expires_idx';
const REVOKED = 'third_party_grant_families_revoked_idx';
const EXPIRES_STATEMENT = `CREATE INDEX CONCURRENTLY "${EXPIRES}" ON "uts"."third_party_grant_families" USING btree ("expires_at");`;
const REVOKED_STATEMENT = `CREATE INDEX CONCURRENTLY "${REVOKED}" ON "uts"."third_party_grant_families" USING btree ("id") WHERE (status = 'revoked'::uts.grant_status);`;
const QUALIFIED: Record<string, string> = {
  [EXPIRES]: `"uts"."${EXPIRES}"`,
  [REVOKED]: `"uts"."${REVOKED}"`,
};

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

async function migration0126(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0126_third_party_grant_families_maintenance_indexes.sql')
  );
  if (!migration) throw new Error('0126 migration is missing from the Drizzle manifest');
  return migration;
}

function indexedColumns(config: { columns: unknown[] }): string[] {
  return config.columns.map(column => {
    if (!is(column, IndexedColumn) || column.name === undefined) {
      throw new Error('Expected an indexed column');
    }
    return column.name;
  });
}

describe('third_party_grant_families maintenance indexes', () => {
  it('declares expiry and revoked partial indexes while preserving existing indexes', () => {
    const indexes = getTableConfig(thirdPartyGrantFamilies).indexes;
    const expires = indexes.find(({ config }) => config.name === EXPIRES)?.config;
    expect(expires).toBeDefined();
    expect(expires!.unique).toBe(false);
    expect(expires!.method).toBe('btree');
    expect(indexedColumns(expires!)).toEqual(['expires_at']);
    expect(expires!.where).toBeUndefined();

    const revoked = indexes.find(({ config }) => config.name === REVOKED)?.config;
    expect(revoked).toBeDefined();
    expect(revoked!.unique).toBe(false);
    expect(revoked!.method).toBe('btree');
    expect(indexedColumns(revoked!)).toEqual(['id']);
    expect(revoked!.where).toBeDefined();

    const names = indexes.map(({ config }) => config.name);
    for (const existing of [
      'third_party_grant_families_account_idx',
      'third_party_grant_families_account_revoked_idx',
      'third_party_grant_families_client_idx',
      'third_party_grant_families_client_id_idx',
      'third_party_grant_families_consent_idx',
    ]) {
      expect(names).toContain(existing);
    }
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 126);
    expect(entry).toMatchObject({
      idx: 126,
      version: '7',
      tag: '0126_third_party_grant_families_maintenance_indexes',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 125);
    expect(previous).toBeDefined();
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8');
    expect(sql.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual([
      EXPIRES_STATEMENT,
      REVOKED_STATEMENT,
    ]);
    const migration = await migration0126();
    expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('runs the index build outside a transaction with lifted timeouts, then records it', async () => {
    const migration = await migration0126();
    const { client, queries, applied } = fakeClient();

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const setRole = queries.findIndex(query => query.text === 'SET ROLE uts_owner');
    const statementTimeout = queries.findIndex(query => query.text === 'SET statement_timeout = 0');
    const lockTimeout = queries.findIndex(query => query.text === 'SET lock_timeout = 0');
    const create = queries.findIndex(query => query.text.trim() === EXPIRES_STATEMENT);
    const secondCreate = queries.findIndex(query => query.text.trim() === REVOKED_STATEMENT);
    const insert = queries.findIndex(query => query.text.startsWith('INSERT INTO uts_migrations'));
    expect(create).toBeGreaterThan(lockTimeout);
    expect(secondCreate).toBeGreaterThan(create);
    expect(lockTimeout).toBeGreaterThan(statementTimeout);
    expect(statementTimeout).toBeGreaterThan(setRole);
    expect(setRole).toBeGreaterThan(-1);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(secondCreate);
      expect(reset).toBeLessThan(insert);
    }
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('skips already-valid indexes on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await migration0126();

    const validRun = fakeClient({ valid: true });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => query.text.trim() === EXPIRES_STATEMENT)).toBe(false);
    expect(validRun.queries.some(query => query.text.trim() === REVOKED_STATEMENT)).toBe(false);
    expect(
      validRun.queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS'))
    ).toBe(false);
    expect(validRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const invalidRun = fakeClient({ valid: false });
    await applyMigrations(invalidRun.client, [migration]);
    const drop = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED[EXPIRES]}`
    );
    const create = invalidRun.queries.findIndex(query => query.text.trim() === EXPIRES_STATEMENT);
    expect(drop).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(drop);
    expect(invalidRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('resets session state and records nothing when the index build fails', async () => {
    const migration = await migration0126();
    const { client, queries, applied } = fakeClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    const failedCreate = queries.findIndex(query => query.text.trim() === EXPIRES_STATEMENT);
    expect(failedCreate).toBeGreaterThan(-1);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(failedCreate);
    }
    expect(queries.some(query => query.text.startsWith('INSERT INTO uts_migrations'))).toBe(false);
    expect(applied).toEqual([]);
  });
});
