import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as AutoRoutingContracts from '@kilocode/auto-routing-contracts';
import { clearRoutingTableCache, getRoutingTable } from './routing-table';
import { stsBinding } from './test-support/sts-bundle';

const SAMPLE_TABLE: AutoRoutingContracts.RoutingTable = {
  version: 'bench-run-1',
  generatedAt: '2026-06-12T00:00:00.000Z',
  minAccuracy: 0.7,
  switchCostFactor: 3,
  bestAccuracySwitchThreshold: 0.05,
  source: 'benchmark',
  routes: {
    'implementation/feature_development': [
      {
        model: 'google/gemini-2.5-flash-lite',
        accuracy: 0.9,
        avgCostUsd: 0.001,
        meetsThreshold: true,
        reasoningEffort: null,
      },
    ],
    'debugging/bug_fixing': [
      {
        model: 'google/gemini-2.5-flash',
        accuracy: 0.85,
        avgCostUsd: 0.002,
        meetsThreshold: true,
        reasoningEffort: null,
      },
    ],
    'planning_design/system_design': [
      {
        model: 'anthropic/claude-sonnet-4.6',
        accuracy: 0.8,
        avgCostUsd: 0.01,
        meetsThreshold: true,
        reasoningEffort: null,
      },
    ],
  },
};

/** A bundle reader that also mints the benchmark token the always-STS origin reads ask for. */
function mintingSts(secrets: Record<string, string | undefined>) {
  return {
    ...stsBinding(secrets),
    async mintTokens(request: { tokens: { audience: string; scope: string }[] }) {
      return {
        status: 'ok' as const,
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'issued' as const,
          audience,
          scope,
          token: 'minted-benchmark-token',
          jti: `jti-${scope}`,
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      };
    },
  };
}

type KvStub = Pick<Env, 'AUTO_ROUTING_CONFIG' | 'BENCHMARK_SERVICE' | 'STS'>;

function makeEnv(
  kvValue: string | null,
  opts: {
    onGet?: () => void;
    read?: (key: string) => Promise<string | null>;
    onPut?: (key: string, value: string, options: unknown) => void;
    originTable?: unknown;
    originStatus?: number;
    originThrow?: boolean;
  } = {}
): KvStub {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    AUTO_ROUTING_CONFIG: {
      get: async (key: string) => {
        opts.onGet?.();
        return opts.read ? opts.read(key) : kvValue;
      },
      getWithMetadata: async (key: string) => {
        opts.onGet?.();
        return { value: opts.read ? await opts.read(key) : kvValue, metadata: null };
      },
      put: async (key: string, value: string, options: unknown) => {
        opts.onPut?.(key, value, options);
      },
    },
    BENCHMARK_SERVICE: {
      fetch: async () => {
        if (opts.originThrow) throw new Error('benchmark unavailable');
        return {
          ok: opts.originStatus === undefined ? true : opts.originStatus < 400,
          status: opts.originStatus ?? 200,
          json: async () =>
            opts.originTable !== undefined
              ? { table: opts.originTable, publishedAt: '2026-06-11T00:00:00.000Z' }
              : { table: null, publishedAt: null },
        };
      },
    },
    STS: mintingSts({ INTERNAL_API_SECRET: 'test-secret' }),
  } as unknown as KvStub;
}

afterEach(() => clearRoutingTableCache());

describe('getRoutingTable', () => {
  it('returns null when the key is missing and origin has no table', async () => {
    expect(await getRoutingTable(makeEnv(null))).toBeNull();
  });

  it('returns null when the stored JSON is invalid and origin has no table', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await getRoutingTable(makeEnv('{"nope":true}'))).toBeNull();
    clearRoutingTableCache();
    expect(await getRoutingTable(makeEnv('not json at all'))).toBeNull();
    warn.mockRestore();
  });

  it('parses and caches a valid stored table without calling origin', async () => {
    let reads = 0;
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ table: null, publishedAt: null }),
    }));
    const env: KvStub = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      AUTO_ROUTING_CONFIG: {
        get: async () => {
          reads++;
          return JSON.stringify(SAMPLE_TABLE);
        },
        getWithMetadata: async () => {
          reads++;
          return { value: JSON.stringify(SAMPLE_TABLE), metadata: null };
        },
        put: async () => {},
      },
      BENCHMARK_SERVICE: { fetch: fetchSpy },
      STS: mintingSts({ INTERNAL_API_SECRET: 'secret' }),
    } as unknown as KvStub;

    const first = await getRoutingTable(env);
    await getRoutingTable(env);
    expect(first?.version).toBe(SAMPLE_TABLE.version);
    expect(reads).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('defaults to efficient and caches frontier tables independently', async () => {
    const frontierTable = { ...SAMPLE_TABLE, version: 'frontier-run-1' };
    const get = vi.fn(async (key: string) =>
      JSON.stringify(key === 'routing_table_frontier_v1' ? frontierTable : SAMPLE_TABLE)
    );
    const env = makeEnv(null, { read: get });
    expect((await getRoutingTable(env))?.version).toBe(SAMPLE_TABLE.version);
    expect((await getRoutingTable(env, 'frontier'))?.version).toBe(frontierTable.version);
    expect((await getRoutingTable(env, 'efficient'))?.version).toBe(SAMPLE_TABLE.version);
    expect(get.mock.calls.map(([key]) => key)).toEqual([
      'routing_table_v1',
      'routing_table_frontier_v1',
    ]);
  });

  it('fetches a missing frontier table from its own origin and KV key', async () => {
    const env = makeEnv(null);
    const frontierTable = { ...SAMPLE_TABLE, version: 'frontier-run-1' };
    const fetch = vi.fn(async () => Response.json({ table: frontierTable, publishedAt: null }));
    const put = vi.fn(async () => {});
    env.BENCHMARK_SERVICE.fetch = fetch;
    env.AUTO_ROUTING_CONFIG.put = put;
    expect((await getRoutingTable(env, 'frontier'))?.version).toBe(frontierTable.version);
    expect(fetch).toHaveBeenCalledWith(
      'https://auto-routing-benchmark/admin/routing-table?router=frontier',
      expect.objectContaining({
        headers: { authorization: 'Bearer minted-benchmark-token' },
      })
    );
    expect(put).toHaveBeenCalledWith(
      'routing_table_frontier_v1',
      JSON.stringify(frontierTable),
      expect.anything()
    );
  });

  it('reads the origin routing table at the shared contract path', async () => {
    const actual = await vi.importActual<typeof AutoRoutingContracts>(
      '@kilocode/auto-routing-contracts'
    );
    vi.doMock('@kilocode/auto-routing-contracts', () => ({
      ...actual,
      BENCHMARK_ROUTING_TABLE_PATH: '/admin/shared-routing-table',
    }));
    try {
      vi.resetModules();
      const { getRoutingTable: mockedGetRoutingTable } = await import('./routing-table');
      const fetch = vi.fn(async () => Response.json({ table: SAMPLE_TABLE, publishedAt: null }));
      const env = makeEnv(null);
      env.BENCHMARK_SERVICE.fetch = fetch;
      await mockedGetRoutingTable(env, 'frontier');
      expect(fetch).toHaveBeenCalledWith(
        'https://auto-routing-benchmark/admin/shared-routing-table?router=frontier',
        expect.anything()
      );
    } finally {
      vi.doUnmock('@kilocode/auto-routing-contracts');
      vi.resetModules();
    }
  });

  it('does not substitute the efficient table when the frontier table is missing', async () => {
    const get = vi.fn(async (key: string) =>
      key === 'routing_table_v1' ? JSON.stringify(SAMPLE_TABLE) : null
    );
    const env = makeEnv(null, { read: get });
    expect(await getRoutingTable(env, 'frontier')).toBeNull();
    expect((await getRoutingTable(env))?.version).toBe(SAMPLE_TABLE.version);
  });

  it('fetches from origin on KV miss, writes to KV with expirationTtl, and returns the table', async () => {
    const puts: Array<{ key: string; value: string; options: unknown }> = [];
    const env = makeEnv(null, {
      originTable: SAMPLE_TABLE,
      onPut: (key, value, options) => puts.push({ key, value, options }),
    });

    const result = await getRoutingTable(env);
    expect(result).toEqual(SAMPLE_TABLE);
    expect(puts).toHaveLength(1);
    expect(puts[0].key).toBe('routing_table_v1');
    expect(puts[0].options).toEqual({
      expirationTtl: 3600,
      metadata: { writtenAt: expect.any(Number) },
    });
  });

  it('returns null when origin responds non-OK', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = makeEnv(null, { originStatus: 500 });
    expect(await getRoutingTable(env)).toBeNull();
    warn.mockRestore();
  });

  it('returns null when origin throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = makeEnv(null, { originThrow: true });
    expect(await getRoutingTable(env)).toBeNull();
    warn.mockRestore();
  });

  it('keeps recognized routes from a stored table with unknown taxonomy keys', async () => {
    const skewed = {
      ...SAMPLE_TABLE,
      routes: {
        ...SAMPLE_TABLE.routes,
        'retired_taxonomy/removed_route': [
          {
            model: 'retired/model',
            accuracy: 0.99,
            avgCostUsd: 0.001,
            meetsThreshold: true,
          },
        ],
      },
      effortByComplexity: {
        'implementation/feature_development': {
          'google/gemini-2.5-flash-lite': {
            low: null,
            high: 'high',
            extreme: 'max',
          },
        },
        'retired_taxonomy/removed_route': { 'retired/model': { high: 'high' } },
      },
    };
    const table = await getRoutingTable(makeEnv(JSON.stringify(skewed)));
    expect(table?.version).toBe(SAMPLE_TABLE.version);
    expect(Object.keys(table?.routes ?? {}).sort()).toEqual(
      Object.keys(SAMPLE_TABLE.routes).sort()
    );
    expect(table?.effortByComplexity).toEqual({
      'implementation/feature_development': {
        'google/gemini-2.5-flash-lite': { low: null, high: 'high' },
      },
    });
  });

  it('keeps recognized routes from a skewed origin response', async () => {
    const skewed = {
      ...SAMPLE_TABLE,
      routes: {
        ...SAMPLE_TABLE.routes,
        'retired_taxonomy/removed_route': [
          {
            model: 'retired/model',
            accuracy: 0.99,
            avgCostUsd: 0.001,
            meetsThreshold: true,
          },
        ],
      },
      effortByComplexity: {
        'implementation/feature_development': {
          'google/gemini-2.5-flash-lite': { low: null, high: 'high', impossible: 'max' },
        },
      },
    };
    const table = await getRoutingTable(makeEnv(null, { originTable: skewed }));
    expect(table?.version).toBe(SAMPLE_TABLE.version);
    expect(Object.keys(table?.routes ?? {}).sort()).toEqual(
      Object.keys(SAMPLE_TABLE.routes).sort()
    );
    expect(table?.effortByComplexity).toEqual({
      'implementation/feature_development': {
        'google/gemini-2.5-flash-lite': { low: null, high: 'high' },
      },
    });
  });

  it('writes the raw origin table to shared KV without consumer stripping', async () => {
    const skewed = {
      ...SAMPLE_TABLE,
      routes: {
        ...SAMPLE_TABLE.routes,
        'retired_taxonomy/removed_route': [
          {
            model: 'retired/model',
            accuracy: 0.99,
            avgCostUsd: 0.001,
            meetsThreshold: true,
          },
        ],
      },
      effortByComplexity: {
        'implementation/feature_development': {
          'google/gemini-2.5-flash-lite': { low: null, high: 'high', extreme: 'max' },
        },
        'retired_taxonomy/removed_route': { 'retired/model': { high: 'high' } },
      },
    };
    const puts: Array<{ key: string; value: string }> = [];
    const env = makeEnv(null, {
      originTable: skewed,
      onPut: (key, value) => puts.push({ key, value }),
    });

    const table = await getRoutingTable(env);

    expect(table?.version).toBe(SAMPLE_TABLE.version);
    expect(Object.keys(table?.routes ?? {}).sort()).toEqual(
      Object.keys(SAMPLE_TABLE.routes).sort()
    );
    expect(puts).toHaveLength(1);
    expect(puts[0]?.key).toBe('routing_table_v1');
    expect(JSON.parse(puts[0]?.value ?? 'null')).toEqual(skewed);
  });

  it('returns null when origin returns a null table', async () => {
    const env = makeEnv(null, { originTable: undefined });
    expect(await getRoutingTable(env)).toBeNull();
  });

  it('hands cache-miss KV writes to ctx.waitUntil and resolves before the put settles', async () => {
    let resolvePut!: () => void;
    const putPromise = new Promise<void>(resolve => {
      resolvePut = resolve;
    });
    const put = vi.fn(() => putPromise);
    const env = makeEnv(null, { originTable: SAMPLE_TABLE });
    env.AUTO_ROUTING_CONFIG.put = put as unknown as KVNamespace['put'];
    const until: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        until.push(promise);
      },
    } as unknown as Parameters<typeof getRoutingTable>[2];

    // Awaiting the read directly lets the origin fetch's STS mint (a real
    // WebCrypto call behind the client's batch window) settle without a timer loop.
    const result = await getRoutingTable(env, 'efficient', ctx);
    expect(result?.version).toBe(SAMPLE_TABLE.version);
    expect(put).toHaveBeenCalledWith('routing_table_v1', JSON.stringify(SAMPLE_TABLE), {
      expirationTtl: 3600,
      metadata: { writtenAt: expect.any(Number) },
    });
    const writePromise = until.at(-1);
    expect(writePromise).toBeDefined();
    let writeCompleted = false;
    void writePromise?.then(() => {
      writeCompleted = true;
    });
    await Promise.resolve();
    expect(writeCompleted).toBe(false);

    resolvePut();
    await writePromise;
    expect(writeCompleted).toBe(true);
  });
});
