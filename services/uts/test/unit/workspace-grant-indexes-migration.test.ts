import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { is } from 'drizzle-orm';
import { IndexedColumn, PgTable, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  MigrationStateError,
  applyMigrations,
  parseDrizzleMigration,
} from '../../scripts/migrator';
import * as schema from '../../src/db/schema';

const DRIZZLE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../drizzle');
const MIGRATION_TAG = '0097_workspace_grant_and_confirmation_indexes';

const expectedIndexes = [
  {
    table: 'worktree_runtime_grants',
    name: 'worktree_runtime_grants_browser_session_idx',
    columns: ['browser_session_id'],
  },
  {
    table: 'worktree_runtime_grants',
    name: 'worktree_runtime_grants_account_org_idx',
    columns: ['account_id', 'org_id'],
  },
  {
    table: 'workspace_sidebar_grants',
    name: 'workspace_sidebar_grants_browser_session_idx',
    columns: ['browser_session_id'],
  },
  {
    table: 'workspace_sidebar_grants',
    name: 'workspace_sidebar_grants_account_org_idx',
    columns: ['account_id', 'org_id'],
  },
  {
    table: 'secret_crud_confirmations',
    name: 'secret_crud_confirmations_browser_session_idx',
    columns: ['browser_session_id'],
  },
] as const;

const tables = new Map<string, ReturnType<typeof getTableConfig>>();
for (const value of Object.values(schema)) {
  if (!is(value, PgTable)) continue;
  const config = getTableConfig(value);
  tables.set(config.name, config);
}

describe('workspace grant and confirmation indexes', () => {
  it('declares every browser_session_id and (account_id, org_id) index concurrently', () => {
    for (const expected of expectedIndexes) {
      const table = tables.get(expected.table);
      expect(table, expected.table).toBeDefined();
      const index = table?.indexes.find(({ config }) => config.name === expected.name)?.config;
      expect(index, expected.name).toBeDefined();
      expect(index?.method ?? 'btree').toBe('btree');
      expect(index?.unique).toBe(false);
      expect(index?.where).toBeUndefined();
      expect(index?.concurrently).toBe(true);
      expect(
        index?.columns.map(column => {
          if (!is(column, IndexedColumn)) {
            throw new Error(`Unexpected index column for ${expected.name}`);
          }
          return column.name;
        })
      ).toEqual([...expected.columns]);
    }
  });

  it('ships a migration containing only concurrent CREATE INDEX statements', async () => {
    const sql = await readFile(path.join(DRIZZLE_DIR, `${MIGRATION_TAG}.sql`), 'utf8');
    const statements = sql
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(expectedIndexes.length);
    for (const expected of expectedIndexes) {
      const statement = statements.find(entry => entry.includes(`"${expected.name}"`));
      expect(statement, expected.name).toBeDefined();
      expect(statement).toMatch(/^CREATE INDEX CONCURRENTLY\b/);
      expect(statement).toContain(`ON "uts"."${expected.table}" USING btree`);
      expect(statement).not.toMatch(/\bIF NOT EXISTS\b/i);
      for (const column of expected.columns) {
        expect(statement).toContain(`"${column}"`);
      }
      const parsed = parseDrizzleMigration(statement ?? '');
      expect(parsed.mode).toBe('concurrent');
      if (parsed.mode !== 'concurrent') continue;
      expect(parsed.statements).toEqual([
        expect.objectContaining({
          indexSchema: 'uts',
          indexName: expected.name,
          tableSchema: 'uts',
          tableName: expected.table,
        }),
      ]);
    }
  });

  it('registers the migration as journal entry 97', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as { entries: { idx: number; when: number; tag: string; breakpoints: boolean }[] };
    const last = journal.entries.at(-1);
    const previous = journal.entries.at(-2);
    expect(last).toMatchObject({
      idx: 97,
      tag: MIGRATION_TAG,
      breakpoints: true,
    });
    expect(last?.when).toBeGreaterThan(previous?.when ?? 0);
  });
});

describe('parseDrizzleMigration concurrent-index validation', () => {
  const valid =
    'CREATE INDEX CONCURRENTLY "example_idx" ON "uts"."example" USING btree ("browser_session_id");';

  it('rejects empty migrations', () => {
    expect(() => parseDrizzleMigration('   ')).toThrow(MigrationStateError);
  });

  it('rejects transaction control statements', () => {
    expect(() => parseDrizzleMigration('COMMIT;')).toThrow(/control transactions/);
  });

  it('rejects IF NOT EXISTS on concurrent index builds', () => {
    expect(() =>
      parseDrizzleMigration(
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS "example_idx" ON "uts"."example" ("browser_session_id");'
      )
    ).toThrow(/IF NOT EXISTS/);
  });

  it('rejects mixing concurrent index builds with transactional statements', () => {
    expect(() =>
      parseDrizzleMigration(
        `${valid}--> statement-breakpoint\nGRANT SELECT ON uts.example TO uts_app;`
      )
    ).toThrow(/mix concurrent index builds/);
  });
});

const validIndexSql =
  'CREATE INDEX CONCURRENTLY "example_valid_idx" ON "uts"."example" USING btree ("browser_session_id");';
const invalidIndexSql =
  'CREATE INDEX CONCURRENTLY "example_invalid_idx" ON "uts"."example" USING btree ("account_id","org_id");';
const migration = {
  name: 'drizzle/0097_workspace_grant_and_confirmation_indexes.sql',
  sql: `${validIndexSql}--> statement-breakpoint\n${invalidIndexSql}`,
  checksum: 'a'.repeat(64),
};

type RecordedIndex = { valid: boolean };

class FakeMigrationClient {
  role = 'admin';
  statementTimeout = '5s';
  lockTimeout = '3s';
  inTransaction = false;
  ddlInsideTransaction = false;
  applied = new Map<string, string>();
  indexes = new Map<string, RecordedIndex>();
  dropped: string[] = [];
  created: string[] = [];
  createLeavesInvalid = false;
  createSession: { role: string; statementTimeout: string; lockTimeout: string } | undefined;
  queries: string[] = [];
  failOn: ((text: string) => Error | undefined) | undefined;

  resetAttempts(prefix: string): string[] {
    return this.queries.filter(text => text.startsWith(prefix));
  }

  async query(input: string | { text: string }, params?: unknown[]) {
    const text = typeof input === 'string' ? input : input.text;
    this.queries.push(text);
    if (this.inTransaction && /^(?:SET\b|CREATE\s+INDEX|DROP\s+INDEX)/i.test(text)) {
      this.ddlInsideTransaction = true;
    }
    const failure = this.failOn?.(text);
    if (failure) throw failure;
    if (text.startsWith('BEGIN')) {
      this.inTransaction = true;
      return { rows: [], rowCount: 0 };
    }
    if (text === 'COMMIT' || text === 'ROLLBACK') {
      this.inTransaction = false;
      return { rows: [], rowCount: 0 };
    }
    if (text === 'SET ROLE uts_owner') {
      this.role = 'uts_owner';
      return { rows: [], rowCount: 0 };
    }
    if (text === 'RESET ROLE') {
      this.role = 'admin';
      return { rows: [], rowCount: 0 };
    }
    if (text === 'SET statement_timeout = 0') {
      this.statementTimeout = '0';
      return { rows: [], rowCount: 0 };
    }
    if (text === 'SET lock_timeout = 0') {
      this.lockTimeout = '0';
      return { rows: [], rowCount: 0 };
    }
    if (text === 'RESET statement_timeout') {
      this.statementTimeout = '5s';
      return { rows: [], rowCount: 0 };
    }
    if (text === 'RESET lock_timeout') {
      this.lockTimeout = '3s';
      return { rows: [], rowCount: 0 };
    }
    if (text.includes('pg_advisory_lock') || text.includes('pg_advisory_unlock')) {
      return { rows: [], rowCount: 0 };
    }
    if (text.includes("to_regclass('uts_migrations.applied')")) {
      return { rows: [{ present: true }], rowCount: 1 };
    }
    if (text.includes('FROM uts_migrations.applied')) {
      return {
        rows: [...this.applied].map(([name, checksum]) => ({ name, checksum })),
        rowCount: this.applied.size,
      };
    }
    if (text.startsWith('INSERT INTO uts_migrations.applied')) {
      this.applied.set(String(params?.[0]), String(params?.[1]));
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('SELECT i.indisvalid AS valid')) {
      const [indexSchema, indexName, tableSchema, tableName] = params as string[];
      const index = this.indexes.get(`${indexSchema}.${indexName}.${tableSchema}.${tableName}`);
      return {
        rows: index === undefined ? [] : [{ valid: index.valid }],
        rowCount: index === undefined ? 0 : 1,
      };
    }
    const drop = /^DROP INDEX CONCURRENTLY IF EXISTS "([^"]+)"\."([^"]+)"$/.exec(text);
    if (drop) {
      const [, schema, name] = drop;
      for (const key of [...this.indexes.keys()]) {
        if (key.startsWith(`${schema}.${name}.`)) this.indexes.delete(key);
      }
      this.dropped.push(`${schema}.${name}`);
      return { rows: [], rowCount: 0 };
    }
    const create =
      /^CREATE INDEX CONCURRENTLY "([^"]+)" ON "([^"]+)"\."([^"]+)" USING btree \(/.exec(text);
    if (create) {
      const [, indexName, tableSchema, tableName] = create;
      this.createSession = {
        role: this.role,
        statementTimeout: this.statementTimeout,
        lockTimeout: this.lockTimeout,
      };
      this.indexes.set(`${tableSchema}.${indexName}.${tableSchema}.${tableName}`, {
        valid: !this.createLeavesInvalid,
      });
      this.created.push(indexName);
      return { rows: [], rowCount: 0 };
    }
    throw new Error(`Unexpected query: ${text}`);
  }
}

async function runFakeMigration(client: FakeMigrationClient) {
  return applyMigrations(client as unknown as pg.Client, [migration]);
}

describe('concurrent-index migration execution', () => {
  it('runs outside a transaction as uts_owner with zero timeouts and retries INVALID indexes', async () => {
    const client = new FakeMigrationClient();
    client.indexes.set('uts.example_valid_idx.uts.example', { valid: true });
    client.indexes.set('uts.example_invalid_idx.uts.example', { valid: false });

    const run = await runFakeMigration(client);

    expect(run).toEqual({
      alreadyApplied: [],
      applied: [migration.name],
    });
    expect(client.ddlInsideTransaction).toBe(false);
    expect(client.created).toEqual(['example_invalid_idx']);
    expect(client.dropped).toEqual(['uts.example_invalid_idx']);
    expect(client.createSession).toEqual({
      role: 'uts_owner',
      statementTimeout: '0',
      lockTimeout: '0',
    });
    expect(client.indexes.get('uts.example_invalid_idx.uts.example')).toEqual({ valid: true });
    expect(client.applied.get(migration.name)).toBe(migration.checksum);
    expect(client.role).toBe('admin');
    expect(client.statementTimeout).toBe('5s');
    expect(client.lockTimeout).toBe('3s');
    expect(client.resetAttempts('RESET ')).toEqual([
      'RESET lock_timeout',
      'RESET statement_timeout',
      'RESET ROLE',
    ]);
    const resets = client.queries.lastIndexOf('RESET ROLE');
    const record = client.queries.findIndex(text => text.startsWith('INSERT INTO uts_migrations'));
    expect(resets).toBeGreaterThanOrEqual(0);
    expect(record).toBeGreaterThan(resets);
  });

  it('fails and records nothing when a built index remains INVALID', async () => {
    const client = new FakeMigrationClient();
    client.createLeavesInvalid = true;

    await expect(runFakeMigration(client)).rejects.toThrow(/is not valid/);

    expect(client.applied.size).toBe(0);
    expect(client.ddlInsideTransaction).toBe(false);
    expect(client.resetAttempts('RESET lock_timeout')).toHaveLength(1);
    expect(client.resetAttempts('RESET statement_timeout')).toHaveLength(1);
    expect(client.resetAttempts('RESET ROLE')).toHaveLength(1);
    expect(client.role).toBe('admin');
  });

  it('preserves the primary error while still attempting every reset', async () => {
    const client = new FakeMigrationClient();
    client.failOn = text => {
      if (text.startsWith('CREATE INDEX CONCURRENTLY')) return new Error('build failed');
      if (text === 'RESET lock_timeout') return new Error('reset failed');
      return undefined;
    };

    await expect(runFakeMigration(client)).rejects.toThrow('build failed');

    expect(client.applied.size).toBe(0);
    expect(client.resetAttempts('RESET lock_timeout')).toHaveLength(1);
    expect(client.resetAttempts('RESET statement_timeout')).toHaveLength(1);
    expect(client.resetAttempts('RESET ROLE')).toHaveLength(1);
  });

  it('propagates a cleanup error after a successful build and records nothing', async () => {
    const client = new FakeMigrationClient();
    client.failOn = text =>
      text === 'RESET statement_timeout' ? new Error('reset failed') : undefined;

    await expect(runFakeMigration(client)).rejects.toThrow('reset failed');

    expect(client.applied.size).toBe(0);
    expect(client.resetAttempts('RESET lock_timeout')).toHaveLength(1);
    expect(client.resetAttempts('RESET statement_timeout')).toHaveLength(1);
    expect(client.resetAttempts('RESET ROLE')).toHaveLength(1);
  });
});
