import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { is, type SQL } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DRIZZLE_DIR, applyMigrations, loadMigrations } from '../../scripts/migrator';
import type * as ClientModule from '../../src/db/client';
import { IdentityStore, type UtsDb } from '../../src/db/client';
import { signInMethods } from '../../src/db/tables';
import type { Env, UtsConfig } from '../../src/env';
import type * as RevocationStoreModule from '../../src/revocation/store';
import { feedEntriesOfTransaction } from '../../src/revocation/store';
import type { SsfTransmitter } from '../../src/ssf/config';
import { lookupSsfAccounts, ssfDeps } from '../../src/ssf/store';
import type { OperationInput, OperationRow } from '../../src/subjects/store';
import { fakeMigrationClient, loadDrizzleMigration } from '../migration-support';

const INDEX = 'sign_in_methods_provider_verified_email_idx';
const INDEX_QUALIFIED = `"uts"."${INDEX}"`;
const PREDICATE = '(verified_email IS NOT NULL)';
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."sign_in_methods" USING btree ("provider","verified_email") WHERE ${PREDICATE};`;
const isBuild = (text: string) => text.trim() === STATEMENT;

const dbClient = vi.hoisted(() => ({
  withIdentityStore: vi.fn(),
  createIdentityStoreSession: vi.fn(),
}));
const ssfStoreMocks = vi.hoisted(() => ({
  applySubjectOperation: vi.fn(),
  lockSubject: vi.fn(async (_tx: unknown, _subject: string) => undefined),
  revocationFeedWatermark: vi.fn(async () => 0),
  publish: vi.fn(async () => 'published' as const),
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof ClientModule>();
  return {
    ...actual,
    withIdentityStore: dbClient.withIdentityStore,
    createIdentityStoreSession: dbClient.createIdentityStoreSession,
  };
});

vi.mock('../../src/subjects/deps', () => ({
  subjectDeps: () => ({
    environment: 'development',
    rpId: 'localhost',
    subjects: async (work: (store: unknown) => Promise<unknown>) => work({}),
    publish: ssfStoreMocks.publish,
  }),
}));

vi.mock('../../src/subjects/authority-locks', () => ({
  lockSubject: ssfStoreMocks.lockSubject,
}));

vi.mock('../../src/revocation/store', async importOriginal => {
  const actual = await importOriginal<typeof RevocationStoreModule>();
  return { ...actual, revocationFeedWatermark: ssfStoreMocks.revocationFeedWatermark };
});

vi.mock('../../src/subjects/revoke-store', () => ({
  applySubjectOperation: ssfStoreMocks.applySubjectOperation,
}));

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
      const command = /^\s*COMMIT\b/i.test(text)
        ? 'COMMIT'
        : /^\s*ROLLBACK\b/i.test(text)
          ? 'ROLLBACK'
          : /^\s*BEGIN\b/i.test(text)
            ? 'BEGIN'
            : 'SELECT';
      return { rows, fields: [], command, rowCount: rows.length, oid: 0 };
    },
  };
  return { client: client as unknown as pg.Client, queries };
}

async function migration0138() {
  return await loadDrizzleMigration('0138_sign_in_methods_provider_verified_email_idx.sql');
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
  dbClient.createIdentityStoreSession.mockReset();
  ssfStoreMocks.applySubjectOperation.mockReset();
  ssfStoreMocks.lockSubject.mockReset();
  ssfStoreMocks.lockSubject.mockResolvedValue(undefined);
  ssfStoreMocks.revocationFeedWatermark.mockReset();
  ssfStoreMocks.revocationFeedWatermark.mockResolvedValue(0);
  ssfStoreMocks.publish.mockClear();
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

describe('SSF shared identity-store session', () => {
  const transmitter: SsfTransmitter = {
    issuer: 'https://idp.example.com',
    provider: 'google',
  };
  const env = {
    IDENTITY_STORE: { connectionString: 'postgres://unused' },
  } as unknown as Env;
  const config = {
    environment: 'development',
    endpoints: { issuer: 'https://uts.example.com' },
  } as unknown as UtsConfig;

  function operationInput(
    subject: string,
    operation: OperationInput['operation'],
    operationId: string
  ): OperationInput {
    return {
      environment: 'development',
      workload: 'ssf',
      operation,
      operationId,
      subject,
      reason: 'ssf_signal',
      actor: 'system:ssf',
      sourceVersion: 0,
    };
  }

  function sharedSession(client: pg.Client, state: { held: boolean; connections: number }) {
    return {
      scope: async <Result>(work: () => Promise<Result>): Promise<Result> => {
        try {
          return await work();
        } finally {
          state.held = false;
        }
      },
      access: async <Result>(work: (store: IdentityStore) => Promise<Result>) => {
        if (!state.held) {
          state.held = true;
          state.connections += 1;
        }
        return await work(new IdentityStore(client));
      },
      track: <Result>(work: Promise<Result>) => work,
      release: () => {
        state.held = false;
      },
    };
  }

  it('reuses one connection across lookup and per-account bounded transactions', async () => {
    const { client, queries } = fakeClient(query =>
      /^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(query.text) ? [] : [['account-1']]
    );
    const state = { held: false, connections: 0 };
    dbClient.createIdentityStoreSession.mockReturnValue(sharedSession(client, state));
    dbClient.withIdentityStore.mockImplementation(
      async (
        _connection: string,
        _context: unknown,
        work: (store: IdentityStore) => Promise<unknown>
      ) => {
        state.connections += 1;
        return await work(new IdentityStore(client));
      }
    );
    const events: string[] = [];
    ssfStoreMocks.lockSubject.mockImplementation(async (_tx: unknown, subject: string) => {
      events.push(`lock:${subject}`);
    });
    ssfStoreMocks.revocationFeedWatermark
      .mockResolvedValueOnce(5)
      .mockResolvedValueOnce(9)
      .mockResolvedValueOnce(12);
    ssfStoreMocks.applySubjectOperation.mockImplementation(
      async (
        _tx: unknown,
        input: OperationInput,
        _mode: string,
        afterFeedSeq?: number
      ): Promise<OperationRow> => {
        events.push(`${input.subject}:${afterFeedSeq}`);
        return { outcome: 'applied', feedEntries: [] };
      }
    );
    const deps = ssfDeps(env, { waitUntil: () => undefined }, config, [transmitter]);
    const store = deps.store!;
    expect(store.scope).toBeTypeOf('function');
    const inputs = [
      operationInput('account-b', 'end-browser-sessions', '00000000-0000-8000-8000-000000000002'),
      operationInput('account-b', 'end-device-sessions', '00000000-0000-8000-8000-000000000003'),
      operationInput('account-a', 'end-device-sessions', '00000000-0000-8000-8000-000000000001'),
    ];

    const result = await store.scope!(async () => {
      const accounts = await store.accounts(transmitter, {
        kind: 'provider_subject',
        value: 'sub-1',
      });
      const rows = await store.applyOperations(inputs);
      return { accounts, rows };
    });

    expect(result.accounts).toEqual(['account-1']);
    expect(result.rows).toHaveLength(3);
    expect(state.connections).toBe(1);
    expect(queries.filter(query => /^\s*BEGIN\b/i.test(query.text))).toHaveLength(2);
    expect(queries.filter(query => /^\s*COMMIT\b/i.test(query.text))).toHaveLength(2);
    expect(events).toEqual([
      'lock:account-b',
      'account-b:5',
      'account-b:9',
      'lock:account-a',
      'account-a:12',
    ]);
    expect(ssfStoreMocks.applySubjectOperation.mock.calls.map(call => call[3])).toEqual([5, 9, 12]);
  });

  it('commits each account transaction independently when a later account fails', async () => {
    const { client, queries } = fakeClient(query =>
      /^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(query.text) ? [] : [['account-1']]
    );
    const state = { held: false, connections: 0 };
    dbClient.createIdentityStoreSession.mockReturnValue(sharedSession(client, state));
    const failure = new Error('lock timeout');
    const applied: string[] = [];
    ssfStoreMocks.applySubjectOperation.mockImplementation(
      async (_tx: unknown, input: OperationInput): Promise<OperationRow> => {
        applied.push(input.subject);
        if (input.subject === 'account-b') throw failure;
        return { outcome: 'applied', feedEntries: [] };
      }
    );
    const deps = ssfDeps(env, { waitUntil: () => undefined }, config, [transmitter]);
    const store = deps.store!;

    await expect(
      store.scope!(() =>
        store.applyOperations([
          operationInput(
            'account-a',
            'end-browser-sessions',
            '00000000-0000-8000-8000-000000000001'
          ),
          operationInput(
            'account-b',
            'end-device-sessions',
            '00000000-0000-8000-8000-000000000002'
          ),
          operationInput(
            'account-c',
            'end-device-sessions',
            '00000000-0000-8000-8000-000000000003'
          ),
        ])
      )
    ).rejects.toBe(failure);

    expect(applied).toEqual(['account-a', 'account-b']);
    expect(state.connections).toBe(1);
    expect(queries.filter(query => /^\s*BEGIN\b/i.test(query.text))).toHaveLength(2);
    expect(queries.filter(query => /^\s*COMMIT\b/i.test(query.text))).toHaveLength(1);
    expect(queries.filter(query => /^\s*ROLLBACK\b/i.test(query.text))).toHaveLength(1);
    const control = queries
      .map(query => query.text.trim().split(/\s+/)[0]?.replace(/;.*$/, '').toUpperCase())
      .filter(step => step === 'BEGIN' || step === 'COMMIT' || step === 'ROLLBACK');
    expect(control).toEqual(['BEGIN', 'COMMIT', 'BEGIN', 'ROLLBACK']);
  });

  it('opens no connection or transaction for empty operations', async () => {
    const { client, queries } = fakeClient();
    const state = { held: false, connections: 0 };
    dbClient.createIdentityStoreSession.mockReturnValue(sharedSession(client, state));
    dbClient.withIdentityStore.mockImplementation(
      async (
        _connection: string,
        _context: unknown,
        work: (store: IdentityStore) => Promise<unknown>
      ) => {
        state.connections += 1;
        return await work(new IdentityStore(client));
      }
    );
    const deps = ssfDeps(env, { waitUntil: () => undefined }, config, [transmitter]);

    await expect(deps.store!.applyOperations([])).resolves.toEqual([]);
    expect(state.connections).toBe(0);
    expect(queries).toHaveLength(0);
  });
});

describe('feedEntriesOfTransaction watermark', () => {
  it('limits a transaction feed read to entries stamped after the watermark', async () => {
    let whereSql = '';
    let whereParams: unknown[] = [];
    const tx = {
      select: () => ({
        from: () => ({
          where: (condition: SQL) => ({
            orderBy: async () => {
              const compiled = new PgDialect().sqlToQuery(condition);
              whereSql = compiled.sql;
              whereParams = compiled.params;
              return [];
            },
          }),
        }),
      }),
    } as unknown as UtsDb;

    await feedEntriesOfTransaction(tx, 41);
    expect(whereSql).toMatch(/"feed_seq"\s*>/i);
    expect(whereParams).toContain(41);

    await feedEntriesOfTransaction(tx);
    expect(whereSql).not.toMatch(/feed_seq/i);
  });
});
