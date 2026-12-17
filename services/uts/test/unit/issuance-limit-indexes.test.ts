import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { is, SQL } from 'drizzle-orm';
import { PgDialect, IndexedColumn, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrations, type Migration } from '../../scripts/migrator';
import * as schema from '../../src/db/schema';

const drizzleDir = fileURLToPath(new URL('../../drizzle', import.meta.url).href);
const migrationTag = '0096_issuance_limit_indexes';
const dialect = new PgDialect();

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  return new Map(
    config.indexes.map(index => [
      index.config.name,
      {
        method: index.config.method,
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        columns: index.config.columns.map(column => {
          if (is(column, SQL)) return dialect.sqlToQuery(column).sql;
          if (!is(column, IndexedColumn)) throw new Error('Unrecognized index column');
          return column.name;
        }),
        where: index.config.where ? dialect.sqlToQuery(index.config.where).sql.trim() : null,
      },
    ])
  );
}

type QueryCall = {
  text: string;
  params?: unknown[];
  queryMode?: string;
  txDepth: number;
};

function createClient(
  options: {
    valid?: Record<string, boolean>;
    failures?: (text: string) => Error | undefined;
  } = {}
) {
  const calls: QueryCall[] = [];
  const applied = new Map<string, string>();
  let txDepth = 0;

  const query = async (
    arg: string | { text: string; queryMode?: string },
    params?: unknown[]
  ): Promise<{ rows: unknown[] }> => {
    const text = typeof arg === 'string' ? arg : arg.text;
    const queryMode = typeof arg === 'string' ? undefined : arg.queryMode;
    calls.push({ text, params, queryMode, txDepth });
    const failure = options.failures?.(text);
    if (failure) throw failure;

    if (text.startsWith('BEGIN')) txDepth += 1;
    if (text === 'COMMIT' || text === 'ROLLBACK') txDepth = Math.max(0, txDepth - 1);

    if (text.includes("to_regclass('uts_migrations.applied')")) {
      return { rows: [{ present: true }] };
    }
    if (text.includes('FROM uts_migrations.applied ORDER BY name')) {
      const rows = [...applied.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, checksum]) => ({ name, checksum }));
      return { rows };
    }
    if (text.includes('i.indisvalid AS valid')) {
      const [nameSchema, indexName] = params as [string, string];
      const key = `${nameSchema}.${indexName}`;
      return {
        rows: key in (options.valid ?? {}) ? [{ valid: options.valid?.[key] }] : [],
      };
    }
    if (text.startsWith('INSERT INTO uts_migrations.applied')) {
      const [name, checksum] = params as [string, string];
      applied.set(name, checksum);
      return { rows: [] };
    }
    return { rows: [] };
  };

  return { client: { query } as unknown as pg.Client, calls, applied };
}

const concurrentStatement = (name: string, table: string, columns: string, where?: string) =>
  `CREATE INDEX CONCURRENTLY "${name}" ON "uts"."${table}" USING btree (${columns})${
    where ? ` WHERE ${where}` : ''
  }`;

const concurrentMigration = (statements: readonly string[]): Migration => ({
  name: `drizzle/${migrationTag}.sql`,
  sql: statements.join('\n--> statement-breakpoint\n'),
  checksum: 'a'.repeat(64),
});

describe('issuance limit indexes', () => {
  it('declares all four indexes as concurrent with the expected predicates', () => {
    const refresh = indexDefinitions(schema.refreshGrants).get(
      'refresh_grants_revoked_account_idx'
    );
    expect(refresh).toEqual({
      method: 'btree',
      unique: false,
      concurrently: true,
      columns: ['account_id', 'revoked_at'],
      where: '((parent_grant_id IS NULL) AND (revoked_at IS NOT NULL))',
    });

    const families = indexDefinitions(schema.thirdPartyGrantFamilies).get(
      'third_party_grant_families_revoked_account_idx'
    );
    expect(families).toEqual({
      method: 'btree',
      unique: false,
      concurrently: true,
      columns: ['account_id', 'revoked_at'],
      where: '(revoked_at IS NOT NULL)',
    });

    const codes = indexDefinitions(schema.authorizationCodes).get(
      'authorization_codes_account_expires_idx'
    );
    expect(codes).toEqual({
      method: 'btree',
      unique: false,
      concurrently: true,
      columns: ['account_id', 'expires_at'],
      where: null,
    });

    const devices = indexDefinitions(schema.deviceCodes).get('device_codes_account_approved_idx');
    expect(devices).toEqual({
      method: 'btree',
      unique: false,
      concurrently: true,
      columns: ['account_id', 'approved_at'],
      where: '(approved_at IS NOT NULL)',
    });
  });

  it('ships only CREATE INDEX CONCURRENTLY statements in the Drizzle migration', () => {
    const migrationPath = path.join(drizzleDir, `${migrationTag}.sql`);
    expect(existsSync(migrationPath)).toBe(true);
    const source = readFileSync(migrationPath, 'utf8');
    const statements = source.split('--> statement-breakpoint').map(part => part.trim());
    expect(statements).toEqual([
      concurrentStatement(
        'refresh_grants_revoked_account_idx',
        'refresh_grants',
        '"account_id","revoked_at"',
        '((parent_grant_id IS NULL) AND (revoked_at IS NOT NULL))'
      ) + ';',
      concurrentStatement(
        'third_party_grant_families_revoked_account_idx',
        'third_party_grant_families',
        '"account_id","revoked_at"',
        '(revoked_at IS NOT NULL)'
      ) + ';',
      concurrentStatement(
        'authorization_codes_account_expires_idx',
        'authorization_codes',
        '"account_id","expires_at"'
      ) + ';',
      concurrentStatement(
        'device_codes_account_approved_idx',
        'device_codes',
        '"account_id","approved_at"',
        '(approved_at IS NOT NULL)'
      ) + ';',
    ]);
  });

  it('appends the journal entry with a strictly increasing timestamp and loads it', async () => {
    const journal = JSON.parse(
      readFileSync(path.join(drizzleDir, 'meta', '_journal.json'), 'utf8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const last = journal.entries.at(-1);
    expect(last).toMatchObject({ idx: 96, tag: migrationTag });
    expect(last?.when).toBeGreaterThan(journal.entries.at(-2)?.when ?? 0);

    const migrations = await loadMigrations();
    expect(migrations.at(-1)?.name).toBe(`drizzle/${migrationTag}.sql`);
  });
});

describe('Drizzle concurrent index migrations', () => {
  it('runs concurrent indexes outside a transaction as uts_owner with timeouts lifted', async () => {
    const statements = [
      concurrentStatement(
        'refresh_grants_revoked_account_idx',
        'refresh_grants',
        '"account_id","revoked_at"',
        '((parent_grant_id IS NULL) AND (revoked_at IS NOT NULL))'
      ),
      concurrentStatement(
        'authorization_codes_account_expires_idx',
        'authorization_codes',
        '"account_id","expires_at"'
      ),
    ];
    const { client, calls, applied } = createClient();
    await applyMigrations(client, [concurrentMigration(statements)]);

    const texts = calls.map(call => call.text);
    expect(texts).toContain('SET ROLE uts_owner');
    expect(texts).toContain('SET statement_timeout = 0');
    expect(texts).toContain('SET lock_timeout = 0');
    expect(texts.indexOf('RESET lock_timeout')).toBeGreaterThan(
      texts.indexOf('SET lock_timeout = 0')
    );
    expect(texts.indexOf('RESET statement_timeout')).toBeGreaterThan(
      texts.indexOf('SET statement_timeout = 0')
    );
    expect(texts.indexOf('RESET ROLE')).toBeGreaterThan(texts.indexOf('SET ROLE uts_owner'));

    const creates = calls.filter(call => call.text.startsWith('CREATE INDEX CONCURRENTLY'));
    expect(creates.map(call => call.text)).toEqual(statements);
    for (const create of creates) {
      expect(create.queryMode).toBe('extended');
      expect(create.txDepth).toBe(0);
    }

    const inserts = calls.filter(call =>
      call.text.startsWith('INSERT INTO uts_migrations.applied')
    );
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.txDepth).toBe(1);
    expect(applied.get(`drizzle/${migrationTag}.sql`)).toBe('a'.repeat(64));
  });

  it('drops invalid leftover indexes and skips already-valid ones', async () => {
    const statements = [
      concurrentStatement(
        'refresh_grants_revoked_account_idx',
        'refresh_grants',
        '"account_id","revoked_at"',
        '((parent_grant_id IS NULL) AND (revoked_at IS NOT NULL))'
      ),
      concurrentStatement(
        'authorization_codes_account_expires_idx',
        'authorization_codes',
        '"account_id","expires_at"'
      ),
    ];
    const { client, calls } = createClient({
      valid: {
        'uts.refresh_grants_revoked_account_idx': false,
        'uts.authorization_codes_account_expires_idx': true,
      },
    });
    await applyMigrations(client, [concurrentMigration(statements)]);

    const dropIndex = calls.findIndex(
      call =>
        call.text === 'DROP INDEX CONCURRENTLY IF EXISTS "uts"."refresh_grants_revoked_account_idx"'
    );
    expect(dropIndex).toBeGreaterThanOrEqual(0);
    expect(calls[dropIndex]?.queryMode).toBe('extended');
    expect(calls[dropIndex]?.txDepth).toBe(0);
    expect(
      calls.filter(call => call.text.startsWith('CREATE INDEX CONCURRENTLY')).map(call => call.text)
    ).toEqual([statements[0]]);
  });

  it('rejects mixed concurrent and non-concurrent statements without executing them', async () => {
    const mixed = concurrentMigration([
      concurrentStatement(
        'authorization_codes_account_expires_idx',
        'authorization_codes',
        '"account_id","expires_at"'
      ),
      'CREATE TABLE uts.extra (id int);',
    ]);
    const { client, calls } = createClient();
    await expect(applyMigrations(client, [mixed])).rejects.toThrow(
      /mix concurrent and non-concurrent/
    );
    expect(calls.some(call => call.text.startsWith('CREATE '))).toBe(false);
  });

  it('rejects transaction control statements in Drizzle migrations', async () => {
    const { client } = createClient();
    await expect(
      applyMigrations(client, [
        { name: `drizzle/${migrationTag}.sql`, sql: 'COMMIT;', checksum: 'a'.repeat(64) },
      ])
    ).rejects.toThrow(/control transactions/);
  });

  it('resets timeouts and role even when a concurrent index build fails', async () => {
    const statements = [
      concurrentStatement(
        'authorization_codes_account_expires_idx',
        'authorization_codes',
        '"account_id","expires_at"'
      ),
    ];
    const { client, calls, applied } = createClient({
      failures: text =>
        text.startsWith('CREATE INDEX CONCURRENTLY') ? new Error('build cancelled') : undefined,
    });
    await expect(applyMigrations(client, [concurrentMigration(statements)])).rejects.toThrow(
      'build cancelled'
    );
    const texts = calls.map(call => call.text);
    expect(texts).toContain('RESET lock_timeout');
    expect(texts).toContain('RESET statement_timeout');
    expect(texts).toContain('RESET ROLE');
    expect(applied.size).toBe(0);
  });

  it('keeps transactional Drizzle migrations in a transaction as uts_owner', async () => {
    const { client, calls } = createClient();
    await applyMigrations(client, [
      {
        name: `drizzle/${migrationTag}.sql`,
        sql: 'CREATE TABLE uts.extra (id int);',
        checksum: 'b'.repeat(64),
      },
    ]);
    const create = calls.find(call => call.text.startsWith('CREATE TABLE'));
    expect(create?.txDepth).toBe(1);
    expect(create?.queryMode).toBe('extended');
    expect(calls.some(call => call.text === 'SET LOCAL ROLE uts_owner')).toBe(true);
    expect(calls.some(call => call.text === 'SET ROLE uts_owner')).toBe(false);
    expect(calls.some(call => call.text === 'SET statement_timeout = 0')).toBe(false);
  });
});
