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

async function migration0109(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0109_workspace_grant_indexes.sql')
  );
  if (!migration) throw new Error('0109 migration is missing from the Drizzle manifest');
  return migration;
}

type TableIndex = {
  columns: (string | undefined)[];
  unique: boolean;
  where: unknown;
};

function tableIndexes(table: Parameters<typeof getTableConfig>[0]): Map<string, TableIndex> {
  const entries: [string, TableIndex][] = [];
  for (const { config } of getTableConfig(table).indexes) {
    if (!config.name) continue;
    entries.push([
      config.name,
      {
        columns: config.columns.map(column =>
          is(column, IndexedColumn) ? column.name : undefined
        ),
        unique: config.unique,
        where: config.where,
      },
    ]);
  }
  return new Map(entries);
}

describe('workspace grant foreign-key and account/org indexes', () => {
  it('declares all four non-unique unfiltered indexes on the Drizzle tables', () => {
    const worktree = tableIndexes(worktreeRuntimeGrants);
    expect(worktree.get(WORKTREE_BROWSER_INDEX)).toEqual({
      columns: ['browser_session_id'],
      unique: false,
      where: undefined,
    });
    expect(worktree.get(WORKTREE_ACCOUNT_ORG_INDEX)).toEqual({
      columns: ['account_id', 'org_id'],
      unique: false,
      where: undefined,
    });
    expect(worktree.has('worktree_runtime_grants_destination_idx')).toBe(true);

    const sidebar = tableIndexes(workspaceSidebarGrants);
    expect(sidebar.get(SIDEBAR_BROWSER_INDEX)).toEqual({
      columns: ['browser_session_id'],
      unique: false,
      where: undefined,
    });
    expect(sidebar.get(SIDEBAR_ACCOUNT_ORG_INDEX)).toEqual({
      columns: ['account_id', 'org_id'],
      unique: false,
      where: undefined,
    });
  });

  it('publishes the migration as concurrent-index-only statements in the journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 109);
    expect(entry).toMatchObject({
      idx: 109,
      tag: '0109_workspace_grant_indexes',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 108);
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const statements = (await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8'))
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(4);
    for (const statement of statements) {
      expect(statement).toMatch(/^CREATE INDEX CONCURRENTLY "/);
      expect(statement).not.toContain('WHERE');
    }
    const expected = [
      {
        name: WORKTREE_BROWSER_INDEX,
        table: 'worktree_runtime_grants',
        columns: '"browser_session_id"',
      },
      {
        name: WORKTREE_ACCOUNT_ORG_INDEX,
        table: 'worktree_runtime_grants',
        columns: '"account_id","org_id"',
      },
      {
        name: SIDEBAR_BROWSER_INDEX,
        table: 'workspace_sidebar_grants',
        columns: '"browser_session_id"',
      },
      {
        name: SIDEBAR_ACCOUNT_ORG_INDEX,
        table: 'workspace_sidebar_grants',
        columns: '"account_id","org_id"',
      },
    ];
    statements.forEach((statement, index) => {
      const { name, table, columns } = expected[index]!;
      expect(statement).toBe(
        `CREATE INDEX CONCURRENTLY "${name}" ON "uts"."${table}" USING btree (${columns});`
      );
    });
  });

  it('builds the indexes outside a transaction, then records the migration', async () => {
    const migration = await migration0109();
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
    expect(creates).toHaveLength(4);
    expect(creates[0]).toBeGreaterThan(lockTimeout);
    expect(firstReset).toBeGreaterThan(creates[3]!);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(creates[3]!);
      expect(reset).toBeLessThan(insert);
    }
    expect(insert).toBeGreaterThan(firstReset);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('skips valid indexes and drops INVALID ones before rebuilding', async () => {
    const migration = await migration0109();
    const invalid = `"uts"."${WORKTREE_BROWSER_INDEX}"`;
    const valid = `"uts"."${SIDEBAR_ACCOUNT_ORG_INDEX}"`;
    const { client, queries, applied } = fakeClient({
      valid: {
        [invalid]: false,
        [valid]: true,
      },
    });

    await applyMigrations(client, [migration]);

    const drop = queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${invalid}`
    );
    const creates = queries
      .map((query, index) => (query.text.startsWith('CREATE INDEX CONCURRENTLY') ? index : -1))
      .filter(index => index !== -1);
    expect(creates).toHaveLength(3);
    expect(queries[creates[0]!]?.text).toContain(WORKTREE_BROWSER_INDEX);
    expect(drop).toBeGreaterThan(-1);
    expect(drop).toBeLessThan(creates[0]!);
    expect(
      queries.some(query => query.text.includes(`DROP INDEX CONCURRENTLY IF EXISTS ${valid}`))
    ).toBe(false);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('resets session state and records nothing when an index build fails', async () => {
    const migration = await migration0109();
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
