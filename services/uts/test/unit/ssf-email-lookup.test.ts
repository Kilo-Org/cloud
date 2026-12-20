import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DRIZZLE_DIR,
  applyMigrations,
  loadMigrations,
  type Migration,
} from '../../scripts/migrator';
import type * as ClientModule from '../../src/db/client';
import { IdentityStore } from '../../src/db/client';
import { signInMethods } from '../../src/db/tables';
import type { SsfTransmitter } from '../../src/ssf/config';
import { lookupSsfAccounts } from '../../src/ssf/store';

const INDEX = 'sign_in_methods_provider_verified_email_idx';
const INDEX_QUALIFIED = `"uts"."${INDEX}"`;
const PREDICATE = '(verified_email IS NOT NULL)';
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."sign_in_methods" USING btree ("provider","verified_email") WHERE ${PREDICATE};`;
const isBuild = (text: string) => text.trim() === STATEMENT;

const dbClient = vi.hoisted(() => ({ withIdentityStore: vi.fn() }));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof ClientModule>();
  return { ...actual, withIdentityStore: dbClient.withIdentityStore };
});

type RecordedQuery = { text: string; values?: unknown[] };
type Query = { text: string; values: readonly unknown[] };

function fakeClient(respond: (query: Query) => unknown[][] = () => []) {
  const queries: Query[] = [];
  const client = {
    async query(
      config: string | { text?: string; values?: readonly unknown[]; rowMode?: string },
      params?: readonly unknown[]
    ) {
      const text = typeof config === 'string' ? config : (config.text ?? '');
      const values = params ?? (typeof config === 'string' ? [] : (config.values ?? []));
      const arrayMode = typeof config !== 'string' && config.rowMode === 'array';
      const query = { text, values };
      queries.push(query);
      const result = respond(query);
      const rows = arrayMode ? result : result.map(row => row[0]);
      return { rows, fields: [], command: 'SELECT', rowCount: rows.length, oid: 0 };
    },
  };
  return { client: client as unknown as pg.Client, queries };
}

type MigratorClient = {
  client: pg.Client;
  queries: RecordedQuery[];
  applied: { name: string; checksum: string }[];
};

function fakeMigrationClient(
  options: { valid?: Record<string, boolean>; failOnCreate?: boolean } = {}
): MigratorClient {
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

async function migration0138(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0138_sign_in_methods_provider_verified_email_idx.sql')
  );
  if (!migration) throw new Error('0138 migration is missing from the Drizzle manifest');
  return migration;
}

function subject(
  client: pg.Client,
  transmitter: SsfTransmitter,
  value: { kind: 'email' | 'provider_subject'; value: string }
): Promise<string[]> {
  dbClient.withIdentityStore.mockImplementation(
    async (
      _connection: string,
      _context: unknown,
      work: (store: IdentityStore) => Promise<unknown>
    ) => await work(new IdentityStore(client))
  );
  return lookupSsfAccounts('postgres://unused', { waitUntil: () => undefined })(transmitter, value);
}

const lookup = (client: pg.Client, transmitter: SsfTransmitter, email: string) =>
  subject(client, transmitter, { kind: 'email', value: email });

beforeEach(() => {
  dbClient.withIdentityStore.mockReset();
});

describe('sign_in_methods verified email index', () => {
  it('declares the partial btree index on the Drizzle table', () => {
    const config = getTableConfig(signInMethods).indexes.find(
      ({ config }) => config.name === INDEX
    )?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    expect(
      config!.columns.map(column => (is(column, IndexedColumn) ? column.name : undefined))
    ).toEqual(['provider', 'verified_email']);
    expect(config!.where).toBeDefined();
    expect(new PgDialect().sqlToQuery(config!.where!).sql).toBe(PREDICATE);
  });

  it('ships a single concurrent-index-only migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 138);
    expect(entry).toMatchObject({
      idx: 138,
      version: '7',
      tag: '0138_sign_in_methods_provider_verified_email_idx',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 137);
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = (await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8')).trim();
    expect(sql).toBe(STATEMENT);
    const manifest = await loadMigrations();
    const migration = manifest.find(({ name }) =>
      name.startsWith('drizzle/0138_sign_in_methods_provider_verified_email_idx.sql')
    );
    expect(migration).toBeDefined();
    expect(migration!.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('builds concurrently outside a transaction and recovers from an INVALID index', async () => {
    const migration = await migration0138();
    const outside = fakeMigrationClient();
    await applyMigrations(outside.client, [migration]);
    expect(outside.queries.some(query => query.text === 'BEGIN')).toBe(false);
    expect(outside.queries.some(query => isBuild(query.text))).toBe(true);
    expect(outside.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const invalid = fakeMigrationClient({ valid: { [INDEX_QUALIFIED]: false } });
    await applyMigrations(invalid.client, [migration]);
    const drop = invalid.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${INDEX_QUALIFIED}`
    );
    const create = invalid.queries.findIndex(query => isBuild(query.text));
    expect(drop).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(drop);
    expect(invalid.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const valid = fakeMigrationClient({ valid: { [INDEX_QUALIFIED]: true } });
    await applyMigrations(valid.client, [migration]);
    expect(valid.queries.some(query => isBuild(query.text))).toBe(false);
    expect(valid.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });
});

describe('SSF account email lookup', () => {
  const provider: SsfTransmitter = {
    issuer: 'https://idp.example.com',
    provider: 'google',
  };
  const workos: SsfTransmitter = {
    issuer: 'https://idp.example.com',
    provider: 'workos',
    workosConnectionId: 'conn-1',
  };

  it('looks up a provider subject directly without joining accounts', async () => {
    const { client, queries } = fakeClient(() => [['account-1']]);
    const result = await subject(client, provider, {
      kind: 'provider_subject',
      value: 'subject-1',
    });
    expect(result).toEqual(['account-1']);
    expect(queries).toHaveLength(1);
    const text = queries[0]!.text.toLowerCase();
    expect(text).toContain('"provider_subject" =');
    expect(text).not.toContain('inner join');
    expect(queries[0]!.values).toEqual(['google', 'subject-1', 8]);
  });

  it('queries verified_email directly with the normalized address and no accounts join', async () => {
    const { client, queries } = fakeClient(() => [['account-1']]);
    const result = await lookup(client, provider, 'User@Example.COM');
    expect(result).toEqual(['account-1']);
    expect(queries).toHaveLength(1);
    const query = queries[0]!;
    const text = query.text.toLowerCase();
    expect(text).toContain('"verified_email" is not null');
    expect(text).toContain('"verified_email" =');
    expect(text).not.toContain('lower(');
    expect(text).not.toContain('inner join');
    expect(query.values).toEqual(['google', 'user@example.com', 8]);
  });

  it('splits the WorkOS fallback into an indexable UNION', async () => {
    const { client, queries } = fakeClient(() => [['account-verified'], ['account-primary']]);
    const result = await lookup(client, workos, 'User@Example.COM');
    expect(result).toEqual(['account-verified', 'account-primary']);
    expect(queries).toHaveLength(1);
    const query = queries[0]!;
    const text = query.text.toLowerCase();
    expect(text).toContain(' union ');
    expect(text).toContain('"verified_email" is not null');
    expect(text).toContain('"verified_email" is null');
    expect(text).toContain('"primary_email" =');
    expect(text).toContain('"provider" =');
    expect(text).toMatch(/limit \$\d+$/);
    expect(text.match(/"workos_connection_id" =/g)).toHaveLength(2);
    expect(query.values).toContain(8);
    expect(query.values).toContain('conn-1');
    expect(query.values).toContain('workos');
    expect(query.values).toContain('user@example.com');
  });

  it('keeps the primary_email fallback inside the WorkOS connection and unverified methods', async () => {
    const { client, queries } = fakeClient(() => [['account-primary']]);
    await lookup(client, workos, 'target@example.com');
    const text = queries[0]!.text.toLowerCase();
    const fallback = text.slice(text.indexOf(' union '));
    expect(fallback).toContain('"accounts"');
    expect(fallback).toContain('"primary_email" =');
    expect(fallback).toContain('"workos_connection_id" =');
    expect(fallback).toContain('"verified_email" is null');
    expect(fallback).toContain('"provider" =');
  });
});
