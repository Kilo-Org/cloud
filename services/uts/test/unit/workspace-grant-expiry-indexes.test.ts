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
import { workspaceSidebarGrants, worktreeRuntimeGrants } from '../../src/db/tables';

const WORKTREE_INDEX = 'worktree_runtime_grants_deadline_idx';
const SIDEBAR_INDEX = 'workspace_sidebar_grants_expires_idx';
const STATEMENTS = [
  `CREATE INDEX CONCURRENTLY "${WORKTREE_INDEX}" ON "uts"."worktree_runtime_grants" USING btree ("deadline");`,
  `CREATE INDEX CONCURRENTLY "${SIDEBAR_INDEX}" ON "uts"."workspace_sidebar_grants" USING btree ("expires_at");`,
];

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

async function migration0137(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0137_workspace_grant_expiry_indexes.sql')
  );
  if (!migration) throw new Error('0137 migration is missing from the Drizzle manifest');
  return migration;
}

function expectExpiryIndex(
  table: Parameters<typeof getTableConfig>[0],
  name: string,
  column: string
) {
  const indexConfig = getTableConfig(table).indexes.find(
    ({ config }) => config.name === name
  )?.config;
  expect(indexConfig).toBeDefined();
  expect(indexConfig!.unique).toBe(false);
  expect(indexConfig!.method).toBe('btree');
  expect(indexConfig!.where).toBeUndefined();
  const columns = indexConfig!.columns.map(entry =>
    is(entry, IndexedColumn) ? entry.name : undefined
  );
  expect(columns).toEqual([column]);
}

describe('workspace grant expiry indexes', () => {
  it('declares non-unique unfiltered btree indexes on deadline and expires_at', () => {
    expectExpiryIndex(worktreeRuntimeGrants, WORKTREE_INDEX, 'deadline');
    expectExpiryIndex(workspaceSidebarGrants, SIDEBAR_INDEX, 'expires_at');
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 137);
    expect(entry).toMatchObject({
      idx: 137,
      version: '7',
      tag: '0137_workspace_grant_expiry_indexes',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 136);
    expect(previous).toBeDefined();
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8');
    expect(sql.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual(
      STATEMENTS
    );
    const migration = await migration0137();
    expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('builds the indexes outside a transaction with lifted timeouts', async () => {
    const migration = await migration0137();
    const { client, queries, applied } = fakeClient();

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const setRole = queries.findIndex(query => query.text === 'SET ROLE uts_owner');
    const statementTimeout = queries.findIndex(query => query.text === 'SET statement_timeout = 0');
    const lockTimeout = queries.findIndex(query => query.text === 'SET lock_timeout = 0');
    const creates = queries
      .map((query, index) =>
        query.text.trim() === STATEMENTS[0] || query.text.trim() === STATEMENTS[1] ? index : -1
      )
      .filter(index => index !== -1);
    const insert = queries.findIndex(query => query.text.startsWith('INSERT INTO uts_migrations'));
    expect(setRole).toBeGreaterThan(-1);
    expect(statementTimeout).toBeGreaterThan(setRole);
    expect(lockTimeout).toBeGreaterThan(statementTimeout);
    expect(creates).toHaveLength(2);
    expect(creates[0]).toBeGreaterThan(lockTimeout);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(creates[1]!);
      expect(reset).toBeLessThan(insert);
    }
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('recovers an INVALID index and leaves an already-valid one alone', async () => {
    const migration = await migration0137();
    const valid = `"uts"."${WORKTREE_INDEX}"`;
    const invalid = `"uts"."${SIDEBAR_INDEX}"`;

    const validRun = fakeClient({ valid: { [valid]: true } });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => query.text.trim() === STATEMENTS[0])).toBe(false);
    expect(validRun.queries.some(query => query.text.trim() === STATEMENTS[1])).toBe(true);
    expect(
      validRun.queries.some(query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${valid}`)
    ).toBe(false);

    const invalidRun = fakeClient({ valid: { [invalid]: false } });
    await applyMigrations(invalidRun.client, [migration]);
    const dropInvalid = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${invalid}`
    );
    const create = invalidRun.queries.findIndex(query => query.text.trim() === STATEMENTS[1]);
    expect(dropInvalid).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(dropInvalid);
  });

  it('records nothing when the index build fails', async () => {
    const migration = await migration0137();
    const { client, queries, applied } = fakeClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    const failedCreate = queries.findIndex(query => query.text.trim() === STATEMENTS[0]);
    expect(failedCreate).toBeGreaterThan(-1);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(failedCreate);
    }
    expect(queries.some(query => query.text.startsWith('INSERT INTO uts_migrations'))).toBe(false);
    expect(applied).toEqual([]);
  });
});
