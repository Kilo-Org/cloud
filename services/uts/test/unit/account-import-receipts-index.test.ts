import { is, SQL } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  MigrationStateError,
  type Migration,
  applyMigrations,
  loadMigrations,
} from '../../scripts/migrator';
import { accountImportReceipts } from '../../src/db/tables';

const INDEX_NAME = 'account_import_receipts_method_idx';
const INDEX_KEY = `uts.${INDEX_NAME}`;
const MIGRATION_NAME = 'drizzle/0096_account_import_receipts_method_index.sql';
const CONCURRENT_SQL =
  'CREATE INDEX CONCURRENTLY "account_import_receipts_method_idx" ON "uts"."account_import_receipts" USING btree ("provider","provider_subject");';
const DROP_SQL = `DROP INDEX CONCURRENTLY IF EXISTS "uts"."${INDEX_NAME}"`;

type QueryCall = {
  text: string;
  values: readonly unknown[] | undefined;
  queryMode: string | undefined;
  inTransaction: boolean;
  role: string;
};

class StubClient {
  inTransaction = false;
  role = 'admin';
  readonly applied = new Map<string, string>();
  readonly indexes = new Map<string, { invalid: boolean }>();
  readonly calls: QueryCall[] = [];
  failCreate: Error | undefined;
  failReset: string | undefined;

  asClient(): pg.Client {
    return this as unknown as pg.Client;
  }

  async query(
    input: string | { text: string; queryMode?: string },
    values?: readonly unknown[]
  ): Promise<{ rows: unknown[] }> {
    const text = typeof input === 'string' ? input : input.text;
    const queryMode = typeof input === 'string' ? undefined : input.queryMode;
    this.calls.push({
      text,
      values,
      queryMode,
      inTransaction: this.inTransaction,
      role: this.role,
    });

    if (/INDEX\s+CONCURRENTLY/i.test(text) && this.inTransaction) {
      const error = new Error(
        'SQLSTATE 25001: CREATE INDEX CONCURRENTLY cannot run inside a transaction block'
      ) as Error & { code: string };
      error.code = '25001';
      throw error;
    }

    if (text.startsWith('SELECT pg_catalog.pg_advisory_lock(')) return { rows: [] };
    if (text.startsWith('SELECT pg_catalog.pg_advisory_unlock(')) return { rows: [] };
    if (text === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY') {
      this.inTransaction = true;
      return { rows: [] };
    }
    if (text.includes("to_regclass('uts_migrations.applied') IS NOT NULL AS present")) {
      return { rows: [{ present: true }] };
    }
    if (text.includes('SELECT name, checksum FROM uts_migrations.applied')) {
      return {
        rows: [...this.applied]
          .map(([name, checksum]) => ({ name, checksum }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    }
    if (text === 'BEGIN') {
      this.inTransaction = true;
      return { rows: [] };
    }
    if (text === 'COMMIT') {
      if (!this.inTransaction) throw new Error('COMMIT without a transaction');
      this.inTransaction = false;
      return { rows: [] };
    }
    if (text === 'ROLLBACK') {
      this.inTransaction = false;
      return { rows: [] };
    }
    if (text === 'SET ROLE uts_owner' || text === 'SET LOCAL ROLE uts_owner') {
      this.role = 'uts_owner';
      return { rows: [] };
    }
    if (
      text === 'SET statement_timeout = 0' ||
      text === 'SET lock_timeout = 0' ||
      text === 'RESET statement_timeout' ||
      text === 'RESET lock_timeout'
    ) {
      if (this.failReset === text) throw new Error(`failed ${text}`);
      return { rows: [] };
    }
    if (text === 'RESET ROLE') {
      if (this.failReset === text) throw new Error(`failed ${text}`);
      this.role = 'admin';
      return { rows: [] };
    }
    if (
      text.includes('pg_catalog.pg_class') &&
      text.includes('pg_catalog.pg_namespace') &&
      text.includes('pg_catalog.pg_index') &&
      text.includes('pg_catalog.pg_constraint')
    ) {
      const [schema, name] = values ?? [];
      return { rows: [{ present: this.indexes.has(`${String(schema)}.${String(name)}`) }] };
    }

    const normalized = text.trim();
    if (normalized.startsWith(DROP_SQL)) {
      if (queryMode !== 'extended') throw new Error('DROP INDEX CONCURRENTLY must use extended');
      this.indexes.delete(INDEX_KEY);
      return { rows: [] };
    }
    if (normalized.startsWith(CONCURRENT_SQL)) {
      if (queryMode !== 'extended') throw new Error('CREATE INDEX CONCURRENTLY must use extended');
      if (this.failCreate) throw this.failCreate;
      this.indexes.set(INDEX_KEY, { invalid: false });
      return { rows: [] };
    }
    if (normalized.startsWith('INSERT INTO uts_migrations.applied')) {
      if (!this.inTransaction) throw new Error('ledger insert must be in a transaction');
      if (this.role !== 'admin') throw new Error('ledger insert must run as admin');
      const [name, checksum] = values ?? [];
      this.applied.set(String(name), String(checksum));
      return { rows: [] };
    }
    if (queryMode === 'extended' && this.inTransaction) {
      return { rows: [] };
    }
    throw new Error(`Unexpected query in stub client: ${text}`);
  }
}

function migration(name: string, sql: string): Migration {
  return { name, sql, checksum: name };
}

function callTexts(client: StubClient): string[] {
  return client.calls.map(call => call.text);
}

describe('account import receipts method index', () => {
  it('declares a concurrent btree index matching the foreign key columns', () => {
    const config = getTableConfig(accountImportReceipts);
    const dialect = new PgDialect();
    const index = config.indexes.find(entry => entry.config.name === INDEX_NAME);
    expect(index).toBeDefined();
    expect(index?.config.method).toBe('btree');
    expect(index?.config.unique).toBe(false);
    expect(index?.config.concurrently).toBe(true);
    expect(index?.config.where).toBeUndefined();
    const indexColumns = index?.config.columns.map(column => {
      if (is(column, SQL)) return dialect.sqlToQuery(column).sql;
      if (is(column, IndexedColumn)) return column.name;
      throw new Error('Unrecognized index column');
    });
    expect(indexColumns).toEqual(['provider', 'provider_subject']);

    const foreignKey = config.foreignKeys.find(
      key => key.getName() === 'account_import_receipts_method_fkey'
    );
    expect(foreignKey).toBeDefined();
    expect(foreignKey?.onDelete).toBe('cascade');
    const foreignColumns = foreignKey?.reference().columns.map(column => column.name);
    expect(foreignColumns).toEqual(['provider', 'provider_subject']);
    expect(indexColumns).toEqual(foreignColumns);
  });

  it('loads the concurrent migration through the Drizzle journal', async () => {
    const migrations = await loadMigrations();
    const last = migrations.at(-1);
    expect(last?.name).toBe(MIGRATION_NAME);
    expect(last?.sql).toBe(`${CONCURRENT_SQL}\n`);
    expect(last?.sql).not.toMatch(/IF NOT EXISTS|\bBEGIN\b|\bCOMMIT\b/i);
  });

  it('runs concurrent index builds outside a transaction under uts_owner, then records the ledger row', async () => {
    const client = new StubClient();
    const result = await applyMigrations(client.asClient(), [
      migration(MIGRATION_NAME, CONCURRENT_SQL),
    ]);
    expect(result).toEqual({ applied: [MIGRATION_NAME], alreadyApplied: [] });
    expect(client.indexes.get(INDEX_KEY)).toEqual({ invalid: false });
    expect(client.applied.get(MIGRATION_NAME)).toBe(MIGRATION_NAME);

    const texts = callTexts(client);
    const setRole = texts.indexOf('SET ROLE uts_owner');
    const statementTimeout = texts.indexOf('SET statement_timeout = 0');
    const lockTimeout = texts.indexOf('SET lock_timeout = 0');
    const catalog = texts.findIndex(text => text.includes('pg_catalog.pg_class'));
    const build = texts.findIndex(text => text.startsWith('CREATE INDEX CONCURRENTLY'));
    expect(setRole).toBeGreaterThan(-1);
    expect(statementTimeout).toBeGreaterThan(setRole);
    expect(lockTimeout).toBeGreaterThan(statementTimeout);
    expect(catalog).toBeGreaterThan(lockTimeout);
    expect(build).toBeGreaterThan(catalog);
    expect(texts.slice(build + 1, build + 4)).toEqual([
      'RESET lock_timeout',
      'RESET statement_timeout',
      'RESET ROLE',
    ]);

    const buildCall = client.calls[build];
    expect(buildCall?.inTransaction).toBe(false);
    expect(buildCall?.queryMode).toBe('extended');
    const catalogCall = client.calls[catalog];
    expect(catalogCall?.values).toEqual(['uts', INDEX_NAME]);
    expect(catalogCall?.role).toBe('uts_owner');
    const insert = client.calls.find(call =>
      call.text.startsWith('INSERT INTO uts_migrations.applied')
    );
    expect(insert?.inTransaction).toBe(true);
    expect(insert?.role).toBe('admin');
  });

  it('drops an INVALID leftover index concurrently before rebuilding it', async () => {
    const client = new StubClient();
    client.indexes.set(INDEX_KEY, { invalid: true });
    await applyMigrations(client.asClient(), [migration(MIGRATION_NAME, CONCURRENT_SQL)]);
    const ddl = client.calls.filter(call =>
      /^(?:DROP|CREATE) INDEX CONCURRENTLY/i.test(call.text)
    );
    expect(ddl.map(call => call.text)).toEqual([DROP_SQL, CONCURRENT_SQL]);
    expect(ddl.every(call => !call.inTransaction && call.queryMode === 'extended')).toBe(true);
    expect(client.indexes.get(INDEX_KEY)).toEqual({ invalid: false });
    expect(client.applied.has(MIGRATION_NAME)).toBe(true);
  });

  it('restores session settings on failure without masking the build error or recording the ledger row', async () => {
    const client = new StubClient();
    client.failCreate = new Error('build failed');
    client.failReset = 'RESET lock_timeout';
    await expect(
      applyMigrations(client.asClient(), [migration(MIGRATION_NAME, CONCURRENT_SQL)])
    ).rejects.toThrow('build failed');
    const texts = callTexts(client);
    const build = texts.findIndex(text => text.startsWith('CREATE INDEX CONCURRENTLY'));
    expect(texts.slice(build + 1)).toEqual(
      expect.arrayContaining(['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE'])
    );
    expect(client.applied.size).toBe(0);
    expect(client.calls.some(call => call.text.startsWith('INSERT INTO'))).toBe(false);
  });

  it('rejects mixed concurrent and blocking statements without executing them', async () => {
    const client = new StubClient();
    const sql = `${CONCURRENT_SQL}\n--> statement-breakpoint\nALTER TABLE "uts"."account_import_receipts" ADD COLUMN "extra" text;`;
    const failure = await applyMigrations(client.asClient(), [
      migration('drizzle/0001_mixed.sql', sql),
    ]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MigrationStateError);
    expect(failure).toHaveProperty(
      'message',
      expect.stringMatching(/mix concurrent and non-concurrent/)
    );
    expect(client.indexes.size).toBe(0);
    expect(client.applied.size).toBe(0);
    expect(client.calls.some(call => /INDEX CONCURRENTLY/.test(call.text))).toBe(false);
  });

  it('rejects transaction control in concurrent and ordinary Drizzle migrations', async () => {
    const concurrent = `${CONCURRENT_SQL}\n--> statement-breakpoint\nCOMMIT;`;
    await expect(
      applyMigrations(new StubClient().asClient(), [
        migration('drizzle/0001_concurrent_tx.sql', concurrent),
      ])
    ).rejects.toThrow('Drizzle migrations may not control transactions');

    const client = new StubClient();
    const ordinary =
      'ALTER TABLE "uts"."account_import_receipts" ADD COLUMN "x" text;\n--> statement-breakpoint\nCOMMIT;';
    await expect(
      applyMigrations(client.asClient(), [migration('drizzle/0001_ordinary_tx.sql', ordinary)])
    ).rejects.toThrow('Drizzle migrations may not control transactions');
    expect(client.applied.size).toBe(0);
  });

  it('rejects concurrent index statements without an explicit name, schema-qualified table, or with IF NOT EXISTS', async () => {
    const malformed = [
      'CREATE INDEX CONCURRENTLY ON "uts"."account_import_receipts" USING btree ("provider");',
      'CREATE INDEX CONCURRENTLY "account_import_receipts_method_idx" ON "account_import_receipts" USING btree ("provider");',
    ];
    for (const sql of malformed) {
      await expect(
        applyMigrations(new StubClient().asClient(), [migration('drizzle/0001_bad.sql', sql)])
      ).rejects.toThrow(/explicit index name and schema-qualified table/);
    }
    const ifNotExists =
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "account_import_receipts_method_idx" ON "uts"."account_import_receipts" USING btree ("provider");';
    await expect(
      applyMigrations(new StubClient().asClient(), [
        migration('drizzle/0001_if_not_exists.sql', ifNotExists),
      ])
    ).rejects.toThrow(/IF NOT EXISTS/);
  });

  it('keeps ordinary Drizzle migrations inside a transaction with SET LOCAL ROLE', async () => {
    const client = new StubClient();
    const sql = 'ALTER TABLE "uts"."account_import_receipts" ADD COLUMN "x" text;';
    const result = await applyMigrations(client.asClient(), [
      migration('drizzle/0001_ordinary.sql', sql),
    ]);
    expect(result.applied).toEqual(['drizzle/0001_ordinary.sql']);
    const ddl = client.calls.find(call => call.text === sql);
    expect(ddl?.inTransaction).toBe(true);
    expect(ddl?.queryMode).toBe('extended');
    const texts = callTexts(client);
    expect(texts).toContain('SET LOCAL ROLE uts_owner');
    expect(texts).not.toContain('SET ROLE uts_owner');
    expect(client.applied.get('drizzle/0001_ordinary.sql')).toBe('drizzle/0001_ordinary.sql');
  });
});
