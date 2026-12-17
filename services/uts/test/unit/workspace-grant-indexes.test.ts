import { is } from 'drizzle-orm';
import { getTableConfig, IndexedColumn } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { MigrationStateError, applyMigrations, loadMigrations } from '../../scripts/migrator';
import { workspaceSidebarGrants, worktreeRuntimeGrants } from '../../src/db/tables';

const MIGRATION_FILE = '0096_workspace_grants_indexes.sql';
const indexStatementPattern =
  /^CREATE INDEX CONCURRENTLY "([^"]+)" ON "uts"\."([^"]+)" USING btree \(([^)]+)\);$/i;

const expectedIndexes = [
  {
    table: workspaceSidebarGrants,
    tableName: 'workspace_sidebar_grants',
    name: 'workspace_sidebar_grants_browser_session_idx',
    columns: ['browser_session_id'],
  },
  {
    table: workspaceSidebarGrants,
    tableName: 'workspace_sidebar_grants',
    name: 'workspace_sidebar_grants_account_org_idx',
    columns: ['account_id', 'org_id'],
  },
  {
    table: worktreeRuntimeGrants,
    tableName: 'worktree_runtime_grants',
    name: 'worktree_runtime_grants_browser_session_idx',
    columns: ['browser_session_id'],
  },
  {
    table: worktreeRuntimeGrants,
    tableName: 'worktree_runtime_grants',
    name: 'worktree_runtime_grants_account_org_idx',
    columns: ['account_id', 'org_id'],
  },
] as const;

type QueryCall = { text: string; values: unknown[] | undefined; queryMode: string | undefined };

class FakeClient {
  calls: QueryCall[] = [];
  applied: { name: string; checksum: string }[] = [];
  indexes = new Map<string, { valid: boolean }>();
  failure: string | undefined;
  ledgerPresent = true;

  async query(
    config: string | { text: string; values?: unknown[]; queryMode?: string },
    values?: unknown[]
  ) {
    const text = typeof config === 'string' ? config : config.text;
    const params = typeof config === 'string' ? values : config.values;
    const queryMode = typeof config === 'string' ? undefined : config.queryMode;
    this.calls.push({ text, values: params, queryMode });
    const sql = text.trim();
    if (sql.includes('FROM pg_catalog.pg_index AS index_status')) {
      const key = `${String(params?.[1] ?? 'uts')}.${String(params?.[0])}`;
      const index = this.indexes.get(key);
      return { rows: index === undefined ? [] : [{ valid: index.valid }] };
    }
    if (sql.startsWith('DROP INDEX CONCURRENTLY IF EXISTS')) {
      const match = /^DROP INDEX CONCURRENTLY IF EXISTS "([^"]+)"\."([^"]+)"$/.exec(sql);
      if (match) this.indexes.delete(`${match[1]}.${match[2]}`);
      return { rows: [] };
    }
    if (sql.startsWith('CREATE INDEX CONCURRENTLY')) {
      const match = /^CREATE INDEX CONCURRENTLY "([^"]+)" ON "([^"]+)"\."([^"]+)"/.exec(sql);
      const name = match?.[1] ?? '';
      if (name === this.failure) throw new Error(`failed to create ${name}`);
      if (match) this.indexes.set(`${match[2]}.${name}`, { valid: true });
      return { rows: [] };
    }
    if (sql.startsWith('INSERT INTO uts_migrations.applied')) {
      this.applied.push({ name: String(params?.[0]), checksum: String(params?.[1]) });
      return { rows: [] };
    }
    if (sql.includes('SELECT name, checksum FROM uts_migrations.applied')) {
      const rows = [...this.applied].sort((a, b) => a.name.localeCompare(b.name));
      return { rows };
    }
    if (sql.includes("to_regclass('uts_migrations.applied') IS NOT NULL AS present")) {
      return { rows: [{ present: this.ledgerPresent }] };
    }
    if (sql.startsWith('SELECT pg_catalog.pg_advisory_lock')) return { rows: [{}] };
    if (sql.startsWith('SELECT pg_catalog.pg_advisory_unlock')) return { rows: [{}] };
    return { rows: [] };
  }
}

function asClient(client: FakeClient): pg.Client {
  return client as unknown as pg.Client;
}

function createdIndexName(text: string): string | undefined {
  return /^CREATE INDEX CONCURRENTLY "([^"]+)"/.exec(text)?.[1];
}

const CONCURRENT_MIGRATION_SQL = [
  'CREATE INDEX CONCURRENTLY "workspace_sidebar_grants_browser_session_idx" ON "uts"."workspace_sidebar_grants" USING btree ("browser_session_id");',
  'CREATE INDEX CONCURRENTLY "workspace_sidebar_grants_account_org_idx" ON "uts"."workspace_sidebar_grants" USING btree ("account_id","org_id");',
  'CREATE INDEX CONCURRENTLY "worktree_runtime_grants_browser_session_idx" ON "uts"."worktree_runtime_grants" USING btree ("browser_session_id");',
  'CREATE INDEX CONCURRENTLY "worktree_runtime_grants_account_org_idx" ON "uts"."worktree_runtime_grants" USING btree ("account_id","org_id");',
].join('--> statement-breakpoint\n');

describe('workspace grant indexes', () => {
  it('declares the four concurrent btree indexes in the Drizzle schema', () => {
    for (const expected of expectedIndexes) {
      const indexes = getTableConfig(expected.table).indexes;
      const index = indexes.find(entry => entry.config.name === expected.name);
      const config = index?.config;
      expect(config, expected.name).toBeDefined();
      if (config === undefined) continue;
      expect(config.concurrently).toBe(true);
      expect(config.unique).toBe(false);
      expect(config.method ?? 'btree').toBe('btree');
      expect(
        config.columns.map(column => {
          if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
          return column.name;
        })
      ).toEqual(expected.columns);
    }
  });

  it('matches migration 0096 statement-by-statement and loads it last', async () => {
    const migrations = await loadMigrations();
    const last = migrations.at(-1);
    expect(last?.name).toBe(`drizzle/${MIGRATION_FILE}`);
    if (!last) return;

    const statements = last.sql
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);
    const parsed = statements.map(statement => {
      const match = indexStatementPattern.exec(statement);
      expect(match, statement).not.toBeNull();
      return {
        name: match?.[1],
        tableName: match?.[2],
        columns: match?.[3]?.split(',').map(column => column.trim().replace(/^"|"$/g, '')),
      };
    });
    expect(parsed).toHaveLength(expectedIndexes.length);
    expect(parsed.sort((a, b) => String(a.name).localeCompare(String(b.name)))).toEqual(
      expectedIndexes
        .map(({ name, tableName, columns }) => ({
          name,
          tableName,
          columns: [...columns],
        }))
        .sort((a, b) => a.name.localeCompare(b.name))
    );
  });

  it('runs concurrent-index-only migrations outside a transaction and skips valid indexes', async () => {
    const fake = new FakeClient();
    fake.indexes.set('uts.workspace_sidebar_grants_browser_session_idx', { valid: true });
    fake.indexes.set('uts.workspace_sidebar_grants_account_org_idx', { valid: false });
    const migration = {
      name: `drizzle/${MIGRATION_FILE}`,
      sql: CONCURRENT_MIGRATION_SQL,
      checksum: 'a'.repeat(64),
    };

    await expect(applyMigrations(asClient(fake), [migration])).resolves.toEqual({
      applied: [migration.name],
      alreadyApplied: [],
    });

    const texts = fake.calls.map(call => call.text);
    expect(texts).toContain('SET ROLE uts_owner');
    expect(texts).toContain('SET statement_timeout = 0');
    expect(texts).toContain('SET lock_timeout = 0');
    expect(texts).toContain('RESET ROLE');
    expect(texts).toContain('RESET statement_timeout');
    expect(texts).toContain('RESET lock_timeout');
    expect(texts.includes('BEGIN')).toBe(false);
    expect(texts.includes('COMMIT')).toBe(false);

    const creates = fake.calls.filter(call => call.text.startsWith('CREATE INDEX CONCURRENTLY'));
    expect(creates.map(call => createdIndexName(call.text))).toEqual([
      'workspace_sidebar_grants_account_org_idx',
      'worktree_runtime_grants_browser_session_idx',
      'worktree_runtime_grants_account_org_idx',
    ]);
    expect(creates.every(call => call.queryMode === 'extended')).toBe(true);
    const drop = texts.findIndex(text => text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS'));
    const recreate = texts.findIndex(text =>
      text.startsWith('CREATE INDEX CONCURRENTLY "workspace_sidebar_grants_account_org_idx"')
    );
    expect(drop).toBeGreaterThan(-1);
    expect(recreate).toBeGreaterThan(drop);
    expect(fake.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('resets session settings and retries after a failed index build', async () => {
    const fake = new FakeClient();
    fake.indexes.set('uts.workspace_sidebar_grants_browser_session_idx', { valid: true });
    fake.indexes.set('uts.workspace_sidebar_grants_account_org_idx', { valid: false });
    fake.failure = 'worktree_runtime_grants_browser_session_idx';
    const migration = {
      name: `drizzle/${MIGRATION_FILE}`,
      sql: CONCURRENT_MIGRATION_SQL,
      checksum: 'b'.repeat(64),
    };

    await expect(applyMigrations(asClient(fake), [migration])).rejects.toThrow(
      /failed to create worktree_runtime_grants_browser_session_idx/
    );
    expect(fake.applied).toEqual([]);
    expect(fake.calls.map(call => call.text)).toEqual(
      expect.arrayContaining(['RESET ROLE', 'RESET statement_timeout', 'RESET lock_timeout'])
    );
    expect(fake.indexes.get('uts.workspace_sidebar_grants_browser_session_idx')).toEqual({
      valid: true,
    });
    expect(fake.indexes.get('uts.workspace_sidebar_grants_account_org_idx')).toEqual({
      valid: true,
    });
    expect(fake.indexes.has('uts.worktree_runtime_grants_browser_session_idx')).toBe(false);

    fake.failure = undefined;
    fake.calls = [];
    await expect(applyMigrations(asClient(fake), [migration])).resolves.toEqual({
      applied: [migration.name],
      alreadyApplied: [],
    });
    const creates = fake.calls
      .filter(call => call.text.startsWith('CREATE INDEX CONCURRENTLY'))
      .map(call => createdIndexName(call.text));
    expect(creates).toEqual([
      'worktree_runtime_grants_browser_session_idx',
      'worktree_runtime_grants_account_org_idx',
    ]);
    expect(fake.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('rejects migrations mixing concurrent indexes with other statements', async () => {
    const fake = new FakeClient();
    const migration = {
      name: 'drizzle/9999_mixed.sql',
      sql: `CREATE INDEX CONCURRENTLY "x_idx" ON "uts"."workspace_sidebar_grants" USING btree ("browser_session_id");--> statement-breakpoint
CREATE TABLE uts.mixed_table (id integer);`,
      checksum: 'c'.repeat(64),
    };

    await expect(applyMigrations(asClient(fake), [migration])).rejects.toThrow(MigrationStateError);
    await expect(applyMigrations(asClient(fake), [migration])).rejects.toThrow(/may not mix/);
    expect(fake.applied).toEqual([]);
    expect(fake.indexes.size).toBe(0);
  });

  it('keeps ordinary Drizzle migrations inside a transaction', async () => {
    const fake = new FakeClient();
    const migration = {
      name: 'drizzle/9999_ordinary.sql',
      sql: 'CREATE TABLE uts.ordinary_table (id integer);',
      checksum: 'd'.repeat(64),
    };

    await expect(applyMigrations(asClient(fake), [migration])).resolves.toEqual({
      applied: [migration.name],
      alreadyApplied: [],
    });
    const texts = fake.calls.map(call => call.text);
    expect(texts).toContain('BEGIN');
    expect(texts).toContain('SET LOCAL ROLE uts_owner');
    expect(texts).toContain('COMMIT');
    expect(texts).not.toContain('SET ROLE uts_owner');
  });
});
