import {
  UTS_ADDITIONAL_IMPORT_PROVIDERS,
  UTS_ENDPOINTS,
  UTS_WEB_HEARTBEAT_ACCEPTANCE_CEILING_MS,
} from '@kilocode/uts-contracts';
import type * as UtsContractsModule from '@kilocode/uts-contracts';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DRIZZLE_DIR } from '../../scripts/migrator';
import type * as ClientModule from '../../src/db/client';
import { IdentityStore, IdentityStoreError, type WaitUntil } from '../../src/db/client';
import type { Env, UtsConfig } from '../../src/env';
import { bulkReadinessDeps } from '../../src/subjects/bulk-readiness';
import { renewReadiness } from '../../src/subjects/readiness-store';

const dbClient = vi.hoisted(() => ({
  withIdentityStore: vi.fn(),
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof ClientModule>();
  return { ...actual, withIdentityStore: dbClient.withIdentityStore };
});

type Query = { text: string; values: readonly unknown[] };
type Respond = (query: Query, queries: readonly Query[]) => unknown[] | undefined;

const isBegin = (text: string) => /^\s*begin\b/i.test(text);
const isCommit = (text: string) => /^\s*commit\b/i.test(text);
const isRollback = (text: string) => /^\s*rollback\b/i.test(text);
const isUpdate = (text: string) => /^\s*update\b/i.test(text);
const isInsert = (text: string) => /^\s*insert\b/i.test(text);
const isSelect = (text: string) => /^\s*select\b/i.test(text);

function fakeClient(respond: Respond = () => undefined) {
  const queries: Query[] = [];
  const client = {
    async query(
      config: string | { text?: string; values?: readonly unknown[]; rowMode?: string },
      params?: readonly unknown[]
    ) {
      const text = typeof config === 'string' ? config : (config.text ?? '');
      const values = typeof config === 'string' ? (params ?? []) : (config.values ?? []);
      const arrayMode = typeof config !== 'string' && config.rowMode === 'array';
      const query = { text, values };
      queries.push(query);
      if (isBegin(text)) return { rows: [], fields: [], command: 'BEGIN', rowCount: 0, oid: 0 };
      if (isCommit(text)) return { rows: [], fields: [], command: 'COMMIT', rowCount: 0, oid: 0 };
      if (isRollback(text))
        return { rows: [], fields: [], command: 'ROLLBACK', rowCount: 0, oid: 0 };
      const result = respond(query, queries) ?? [];
      // Drizzle asks pg for array rows and maps them positionally using its field metadata;
      // the fixtures describe rows by property name in select/projection order.
      const rows = arrayMode
        ? result.map(row => (Array.isArray(row) ? row : Object.values(row as object)))
        : result;
      const command = isUpdate(text) ? 'UPDATE' : isInsert(text) ? 'INSERT' : 'SELECT';
      return { rows, fields: [], command, rowCount: rows.length, oid: 0 };
    },
  };
  return { client, queries };
}

function inTransaction(queries: readonly Query[]): boolean {
  let active = false;
  for (const query of queries) {
    if (isBegin(query.text)) active = true;
    else if (isCommit(query.text) || isRollback(query.text)) active = false;
  }
  return active;
}

const heartbeat = { accept_by: 1_800_000_000_000, generation: 7 };

describe('renewReadiness', () => {
  it('advances an existing row with one conditional autocommit UPDATE', async () => {
    const { client, queries } = fakeClient(query =>
      isUpdate(query.text) ? [{ generation: '7' }] : undefined
    );
    const store = new IdentityStore(client as unknown as pg.Client);

    expect(await renewReadiness(store, 'production', heartbeat)).toBe(true);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.text).toMatch(/^update "uts"."web_authority_readiness"/i);
    expect(queries[0]?.text).toMatch(/"generation" < \$\d+/);
    expect(queries[0]?.text).toContain('clock_timestamp()');
    expect(queries[0]?.text).toContain(
      `interval '${UTS_WEB_HEARTBEAT_ACCEPTANCE_CEILING_MS} milliseconds'`
    );
    expect(queries[0]?.text).toMatch(/returning "generation"/i);
  });

  it('derives the acceptance interval from the shared contract ceiling at runtime', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => {
      const actual = (await importOriginal()) as typeof UtsContractsModule;
      return { ...actual, UTS_WEB_HEARTBEAT_ACCEPTANCE_CEILING_MS: 27_500 };
    });
    try {
      const { renewReadiness: renewWithMockedCeiling } =
        await import('../../src/subjects/readiness-store');
      const { client, queries } = fakeClient(query =>
        isUpdate(query.text) ? [{ generation: '7' }] : undefined
      );
      const store = new IdentityStore(client as unknown as pg.Client);

      expect(await renewWithMockedCeiling(store, 'production', heartbeat)).toBe(true);
      expect(queries[0]?.text).toContain("interval '27500 milliseconds'");
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.resetModules();
    }
  });

  it.each([
    { label: 'an exact replay', stored: '7', replay: true, expected: true },
    { label: 'a replay with another cutoff', stored: '7', replay: false, expected: false },
    { label: 'a stale generation', stored: '8', replay: true, expected: false },
    { label: 'an out-of-window newer generation', stored: '6', replay: false, expected: false },
  ])(
    'returns $expected for $label without bootstrapping or opening a transaction',
    async ({ stored, replay, expected }) => {
      const { client, queries } = fakeClient(query => {
        if (isUpdate(query.text)) return [];
        if (isSelect(query.text)) return [{ generation: stored, replay }];
        return undefined;
      });
      const store = new IdentityStore(client as unknown as pg.Client);

      expect(await renewReadiness(store, 'production', heartbeat)).toBe(expected);
      expect(queries).toHaveLength(2);
      expect(queries.some(query => isUpdate(query.text))).toBe(true);
      expect(queries.some(query => isInsert(query.text))).toBe(false);
      expect(queries.some(query => isBegin(query.text))).toBe(false);
    }
  );

  it('bootstraps a missing environment row in a bounded transaction and advances it', async () => {
    let inserted = false;
    const { client, queries } = fakeClient((query, seen) => {
      if (isInsert(query.text)) {
        inserted = true;
        return [];
      }
      if (isSelect(query.text)) {
        return query.text.toLowerCase().includes('for update') ? [{ generation: '0' }] : [];
      }
      if (isUpdate(query.text)) {
        return inserted && inTransaction(seen) ? [{ generation: '7' }] : [];
      }
      return undefined;
    });
    const store = new IdentityStore(client as unknown as pg.Client);

    expect(await renewReadiness(store, 'development', heartbeat)).toBe(true);
    const begin = queries.findIndex(query => isBegin(query.text));
    const insertIndex = queries.findIndex(query => isInsert(query.text));
    const lock = queries.findIndex(
      query => isSelect(query.text) && query.text.toLowerCase().includes('for update')
    );
    const commit = queries.findIndex(query => isCommit(query.text));
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(insertIndex).toBeGreaterThan(begin);
    expect(lock).toBeGreaterThan(insertIndex);
    expect(commit).toBeGreaterThan(lock);
  });

  it('leaves a stale first heartbeat at generation 0', async () => {
    let inserted = false;
    const { client, queries } = fakeClient(query => {
      if (isInsert(query.text)) {
        inserted = true;
        return [];
      }
      if (isSelect(query.text)) {
        return query.text.toLowerCase().includes('for update') ? [{ generation: '0' }] : [];
      }
      if (isUpdate(query.text)) return [];
      return undefined;
    });
    const store = new IdentityStore(client as unknown as pg.Client);

    expect(await renewReadiness(store, 'development', { accept_by: 1, generation: 1 })).toBe(false);
    expect(inserted).toBe(true);
    expect(queries.filter(query => isUpdate(query.text))).toHaveLength(2);
    expect(queries.some(query => isCommit(query.text))).toBe(true);
  });

  it('rejects an unknown environment during cold-start bootstrap', async () => {
    const { client, queries } = fakeClient(query => {
      if (isInsert(query.text)) {
        throw Object.assign(new pg.DatabaseError('check violated', 0, 'error'), {
          code: '23514',
          constraint: 'web_authority_readiness_environment_check',
        });
      }
      if (isUpdate(query.text)) return [];
      if (isSelect(query.text)) return [];
      return undefined;
    });
    const store = new IdentityStore(client as unknown as pg.Client);

    await expect(renewReadiness(store, 'unknown' as never, heartbeat)).rejects.toMatchObject({
      failure: 'permanent',
      sqlState: '23514',
      constraint: 'web_authority_readiness_environment_check',
    });
    expect(queries.some(query => isInsert(query.text))).toBe(true);
    expect(queries.some(query => isRollback(query.text))).toBe(true);
  });
});

const config: UtsConfig = {
  environment: 'production',
  endpoints: UTS_ENDPOINTS.production,
  jurisdiction: 'eu',
  relyingParty: { rpId: 'app.kilo.ai', origins: ['https://app.kilo.ai'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const env = {
  IDENTITY_STORE: { connectionString: 'postgres://primary' },
  IDENTITY_STORE_IMPORT: { connectionString: 'postgres://import' },
  UTS_ACCOUNT_IMPORT_ADDITIONAL_PROVIDERS: 'workos',
} as unknown as Env;

const context: WaitUntil = { waitUntil() {} };

function wireStore(store: IdentityStore) {
  let connections = 0;
  dbClient.withIdentityStore.mockImplementation(
    async (
      _connectionString: string,
      _context: WaitUntil,
      work: (opened: IdentityStore) => Promise<unknown>
    ) => {
      connections++;
      return await work(store);
    }
  );
  return () => connections;
}

describe('bulkReadinessDeps additional providers', () => {
  afterEach(() => {
    dbClient.withIdentityStore.mockReset();
  });

  it('accepts the derived provider list and rejects base, unknown, or over-cap values', () => {
    const envWith = (providers: string) =>
      ({ ...env, UTS_ACCOUNT_IMPORT_ADDITIONAL_PROVIDERS: providers }) as Env;

    expect(
      bulkReadinessDeps(envWith(UTS_ADDITIONAL_IMPORT_PROVIDERS.join(',')), config, context)
    ).not.toBeNull();
    expect(bulkReadinessDeps(envWith('google'), config, context)).toBeNull();
    expect(bulkReadinessDeps(envWith('not-a-provider'), config, context)).toBeNull();
    const overCap = [...UTS_ADDITIONAL_IMPORT_PROVIDERS, UTS_ADDITIONAL_IMPORT_PROVIDERS[0]];
    expect(bulkReadinessDeps(envWith(overCap.join(',')), config, context)).toBeNull();
  });
});

describe('web authority readiness progress trigger', () => {
  it('matches the shared heartbeat acceptance ceiling from the latest migration definition', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as { entries: { tag: string }[] };
    let latestDefinition: string | undefined;
    for (const { tag } of journal.entries) {
      const sqlText = await readFile(path.join(DRIZZLE_DIR, `${tag}.sql`), 'utf8');
      if (sqlText.includes('FUNCTION uts.guard_web_authority_readiness_progress()')) {
        latestDefinition = sqlText;
      }
    }
    expect(latestDefinition).toContain(
      `interval '${UTS_WEB_HEARTBEAT_ACCEPTANCE_CEILING_MS} milliseconds'`
    );
  });
});

describe('bulkReadinessDeps renew', () => {
  afterEach(() => {
    dbClient.withIdentityStore.mockReset();
  });

  it('renews and checks committed freshness over one identity-store connection', async () => {
    const { client, queries } = fakeClient(query => {
      if (isUpdate(query.text)) return [{ generation: '7' }];
      if (isSelect(query.text) && query.text.includes('clock_timestamp()')) {
        return [{ environment: 'production' }];
      }
      return undefined;
    });
    const connections = wireStore(new IdentityStore(client as unknown as pg.Client));
    const bulk = bulkReadinessDeps(env, config, context);
    if (bulk === null) throw new Error('bulk readiness was not admitted');

    expect(await bulk.renew(heartbeat)).toBe('accepted');
    expect(connections()).toBe(1);
    expect(queries).toHaveLength(2);
    expect(queries[0]?.text).toMatch(/^update/i);
    expect(queries[1]?.text).toMatch(/^select/i);
  });

  it('refuses when the committed row is no longer fresh on the receiver clock', async () => {
    const { client, queries } = fakeClient(query =>
      isUpdate(query.text) ? [{ generation: '7' }] : []
    );
    const connections = wireStore(new IdentityStore(client as unknown as pg.Client));
    const bulk = bulkReadinessDeps(env, config, context);
    if (bulk === null) throw new Error('bulk readiness was not admitted');

    expect(await bulk.renew(heartbeat)).toBe('refused');
    expect(connections()).toBe(1);
    expect(queries.filter(query => isSelect(query.text))).toHaveLength(1);
  });

  it('returns null on a bootstrap constraint failure after one connection', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { client } = fakeClient(query => {
      if (isInsert(query.text)) {
        throw Object.assign(new pg.DatabaseError('check violated', 0, 'error'), {
          code: '23514',
          constraint: 'web_authority_readiness_environment_check',
        });
      }
      if (isUpdate(query.text)) return [];
      if (isSelect(query.text)) return [];
      return undefined;
    });
    const connections = wireStore(new IdentityStore(client as unknown as pg.Client));
    const bulk = bulkReadinessDeps(env, config, context);
    if (bulk === null) throw new Error('bulk readiness was not admitted');

    expect(await bulk.renew(heartbeat)).toBeNull();
    expect(connections()).toBe(1);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(JSON.parse(errors.mock.calls[0]?.[0] as string)).toEqual({
      event: 'uts.bulk_readiness.failed',
      operation: 'renew',
      error: 'IdentityStoreError',
      failure: 'permanent',
      sqlState: '23514',
      constraint: 'web_authority_readiness_environment_check',
    });
    errors.mockRestore();
  });
});

describe('bulkReadinessDeps failure logging', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    dbClient.withIdentityStore.mockReset();
  });

  const permanentError = new IdentityStoreError('permanent', {
    sqlState: '23514',
    constraint: 'web_authority_readiness_environment_check',
    table: 'web_authority_readiness',
    systemCode: undefined,
  });
  const retryableError = new IdentityStoreError('retryable', {
    sqlState: undefined,
    constraint: undefined,
    table: undefined,
    systemCode: 'ETIMEDOUT',
  });
  const connectionDetail = 'postgres://primary/readiness-test';
  const genericError = new Error(`connection failed: ${connectionDetail}`);
  const nonErrorThrow = `raw failure: ${connectionDetail}`;

  const cases = [
    {
      name: 'a retryable IdentityStoreError',
      error: retryableError,
      fields: {
        error: 'IdentityStoreError',
        failure: 'retryable',
        systemCode: 'ETIMEDOUT',
      },
    },
    {
      name: 'a permanent IdentityStoreError',
      error: permanentError,
      fields: {
        error: 'IdentityStoreError',
        failure: 'permanent',
        sqlState: '23514',
        constraint: 'web_authority_readiness_environment_check',
        table: 'web_authority_readiness',
      },
    },
    {
      name: 'a generic Error',
      error: genericError,
      fields: { error: 'Error' },
    },
    {
      name: 'a non-Error throw',
      error: nonErrorThrow,
      fields: { error: 'unknown' },
    },
  ];

  function assertFailureLog(
    calls: readonly unknown[][],
    operation: 'ready' | 'renew',
    fields: Record<string, string | undefined>
  ) {
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call).toHaveLength(1);
    const line = call?.[0];
    expect(typeof line).toBe('string');
    expect(JSON.parse(line as string)).toEqual({
      event: 'uts.bulk_readiness.failed',
      operation,
      ...fields,
    });
    expect(line).not.toContain(connectionDetail);
    expect(line).not.toContain('postgres://');
  }

  it.each(cases)(
    'ready logs $name without leaking error text and returns false',
    async ({ error, fields }) => {
      dbClient.withIdentityStore.mockRejectedValue(error);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const bulk = bulkReadinessDeps(env, config, context);
      if (bulk === null) throw new Error('bulk readiness was not admitted');

      expect(await bulk.ready()).toBe(false);
      assertFailureLog(errors.mock.calls, 'ready', fields);
    }
  );

  it.each(cases)(
    'renew logs $name without leaking error text and returns null',
    async ({ error, fields }) => {
      dbClient.withIdentityStore.mockRejectedValue(error);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const bulk = bulkReadinessDeps(env, config, context);
      if (bulk === null) throw new Error('bulk readiness was not admitted');

      expect(await bulk.renew(heartbeat)).toBeNull();
      assertFailureLog(errors.mock.calls, 'renew', fields);
    }
  );

  it('does not log on ready success or not-ready results', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const bulk = bulkReadinessDeps(env, config, context);
    if (bulk === null) throw new Error('bulk readiness was not admitted');

    const ready = fakeClient(query =>
      isSelect(query.text) ? [{ environment: 'production' }] : undefined
    );
    wireStore(new IdentityStore(ready.client as unknown as pg.Client));
    expect(await bulk.ready()).toBe(true);
    expect(errors).not.toHaveBeenCalled();

    const notReady = fakeClient(() => []);
    wireStore(new IdentityStore(notReady.client as unknown as pg.Client));
    expect(await bulk.ready()).toBe(false);
    expect(errors).not.toHaveBeenCalled();
  });

  it('does not log on renew accepted or refused results', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const bulk = bulkReadinessDeps(env, config, context);
    if (bulk === null) throw new Error('bulk readiness was not admitted');

    const accepted = fakeClient(query => {
      if (isUpdate(query.text)) return [{ generation: '7' }];
      if (isSelect(query.text) && query.text.includes('clock_timestamp()')) {
        return [{ environment: 'production' }];
      }
      return undefined;
    });
    wireStore(new IdentityStore(accepted.client as unknown as pg.Client));
    expect(await bulk.renew(heartbeat)).toBe('accepted');
    expect(errors).not.toHaveBeenCalled();

    const refused = fakeClient(query => (isUpdate(query.text) ? [{ generation: '7' }] : []));
    wireStore(new IdentityStore(refused.client as unknown as pg.Client));
    expect(await bulk.renew(heartbeat)).toBe('refused');
    expect(errors).not.toHaveBeenCalled();
  });
});
