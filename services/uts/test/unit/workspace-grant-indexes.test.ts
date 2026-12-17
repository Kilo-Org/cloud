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

const WORKTREE_BROWSER_INDEX = 'worktree_runtime_grants_browser_session_idx';
const WORKTREE_ACCOUNT_ORG_INDEX = 'worktree_runtime_grants_account_org_idx';
const SIDEBAR_BROWSER_INDEX = 'workspace_sidebar_grants_browser_session_idx';
const SIDEBAR_ACCOUNT_ORG_INDEX = 'workspace_sidebar_grants_account_org_idx';
const ALL_INDEXES = [
  {
    name: WORKTREE_BROWSER_INDEX,
    table: 'worktree_runtime_grants',
    columns: '("browser_session_id")',
  },
  {
    name: WORKTREE_ACCOUNT_ORG_INDEX,
    table: 'worktree_runtime_grants',
    columns: '("account_id","org_id")',
  },
  {
    name: SIDEBAR_BROWSER_INDEX,
    table: 'workspace_sidebar_grants',
    columns: '("browser_session_id")',
  },
  {
    name: SIDEBAR_ACCOUNT_ORG_INDEX,
    table: 'workspace_sidebar_grants',
    columns: '("account_id","org_id")',
  },
] as const;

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

async function migration0099(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0099_workspace_grant_indexes.sql')
  );
  if (!migration) throw new Error('0099 migration is missing from the Drizzle manifest');
  return migration;
}

describe('workspace grant tables foreign-key and account/org indexes', () => {
  it('declares the concurrent-migration indexes on both Drizzle tables', () => {
    const worktreeIndexes = new Map(
      getTableConfig(worktreeRuntimeGrants).indexes.map(({ config }) => [
        config.name,
        config.columns.map(column => (is(column, IndexedColumn) ? column.name : undefined)),
      ])
    );
    const sidebarIndexes = new Map(
      getTableConfig(workspaceSidebarGrants).indexes.map(({ config }) => [
        config.name,
        config.columns.map(column => (is(column, IndexedColumn) ? column.name : undefined)),
      ])
    );
    expect(worktreeIndexes.get(WORKTREE_BROWSER_INDEX)).toEqual(['browser_session_id']);
    expect(worktreeIndexes.get(WORKTREE_ACCOUNT_ORG_INDEX)).toEqual(['account_id', 'org_id']);
    expect(worktreeIndexes.has('worktree_runtime_grants_destination_idx')).toBe(true);
    expect(sidebarIndexes.get(SIDEBAR_BROWSER_INDEX)).toEqual(['browser_session_id']);
    expect(sidebarIndexes.get(SIDEBAR_ACCOUNT_ORG_INDEX)).toEqual(['account_id', 'org_id']);
  });

  it('publishes the migration as concurrent-index-only statements in the journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 99);
    expect(entry).toMatchObject({
      idx: 99,
      version: '7',
      tag: '0099_workspace_grant_indexes',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 98);
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const statements = (await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8'))
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(ALL_INDEXES.length);
    ALL_INDEXES.forEach((expected, index) => {
      const statement = statements[index]!;
      expect(statement).toMatch(/^CREATE INDEX CONCURRENTLY /);
      expect(statement).toContain(`"${expected.name}"`);
      expect(statement).toContain(`ON "uts"."${expected.table}" USING btree ${expected.columns}`);
    });
  });

  it('builds the indexes outside a transaction, then records the migration', async () => {
    const migration = await migration0099();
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
    expect(creates).toHaveLength(ALL_INDEXES.length);
    expect(creates[0]).toBeGreaterThan(lockTimeout);
    expect(firstReset).toBeGreaterThan(creates[creates.length - 1]!);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(creates[creates.length - 1]!);
      expect(reset).toBeLessThan(insert);
    }
    expect(insert).toBeGreaterThan(firstReset);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('skips valid indexes and drops INVALID ones before rebuilding', async () => {
    const migration = await migration0099();
    const invalidName = WORKTREE_ACCOUNT_ORG_INDEX;
    const validName = SIDEBAR_BROWSER_INDEX;
    const { client, queries, applied } = fakeClient({
      valid: {
        [`"uts"."${invalidName}"`]: false,
        [`"uts"."${validName}"`]: true,
      },
    });

    await applyMigrations(client, [migration]);

    const drop = queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS "uts"."${invalidName}"`
    );
    const creates = queries
      .map((query, index) => (query.text.startsWith('CREATE INDEX CONCURRENTLY') ? index : -1))
      .filter(index => index !== -1);
    expect(creates).toHaveLength(ALL_INDEXES.length - 1);
    const invalidCreate = creates.find(index => queries[index]?.text.includes(invalidName));
    expect(invalidCreate).toBeGreaterThan(-1);
    expect(drop).toBeGreaterThan(-1);
    expect(drop).toBeLessThan(invalidCreate!);
    expect(
      queries.some(query =>
        query.text.includes(`DROP INDEX CONCURRENTLY IF EXISTS "uts"."${validName}"`)
      )
    ).toBe(false);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('resets session state and records nothing when an index build fails', async () => {
    const migration = await migration0099();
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
});
