import {
  BenchmarkConfigSchema,
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
  resolveBenchmarkIdentity,
} from '@kilocode/auto-routing-contracts';
import {
  KILO_API_AUDIENCE,
  KILO_API_BENCHMARK_CATALOG_SCOPE,
  UTS_BOT_TOKEN_PATH,
  UTS_ENDPOINTS,
} from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateBenchmarkBotTokenCache } from './benchmark-token';
import {
  fetchExecutableBenchmarkModelCatalog,
  invalidateExecutableBenchmarkModelCatalogCache,
} from './executable-models';
import {
  UTS_TEST_MINT_URL,
  mintingStsBinding,
  utsBotTokenAnswer,
} from './test-support/uts-bot-token';

const config = BenchmarkConfigSchema.parse({
  classifierModels: ['classifier/model'],
  deciderModels: [{ id: 'candidate/model' }],
  minAccuracy: 0.7,
  benchmarkUserId: DEFAULT_BENCHMARK_USER_ID,
  benchmarkOrgId: DEFAULT_BENCHMARK_ORG_ID,
  updatedAt: null,
  updatedBy: null,
});
const env = {
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
  STS: mintingStsBinding({}),
  KILO_CLI_API_URL: 'http://localhost:3000',
} as unknown as Env;

function catalogFetch(
  minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE)
) {
  return vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(minted))
    .mockResolvedValueOnce(
      Response.json({
        data: [
          { id: 'candidate/model', supported_parameters: ['tools', 'temperature'] },
          { id: 'text/model', supported_parameters: ['temperature'] },
          { id: 'no-parameters/model', supported_parameters: [] },
          { id: 'legacy/model' },
          {
            id: 'text-image/model',
            supported_parameters: ['tools'],
            architecture: { output_modalities: ['text', 'image'] },
          },
          {
            id: 'image/model',
            supported_parameters: ['tools'],
            architecture: { output_modalities: ['image'] },
          },
          {
            id: 'audio/model',
            supported_parameters: ['tools'],
            architecture: { output_modalities: ['audio'] },
          },
        ],
      })
    );
}

beforeEach(() => {
  invalidateExecutableBenchmarkModelCatalogCache();
  invalidateBenchmarkBotTokenCache();
});

describe('executable benchmark catalog', () => {
  it('mints a kilo-api token for the benchmark identity and sends it only to the organization catalog', async () => {
    const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
    const fetch = catalogFetch(minted);
    const catalog = await fetchExecutableBenchmarkModelCatalog(
      env,
      resolveBenchmarkIdentity(config),
      fetch
    );
    const [tokenCall, modelsCall] = fetch.mock.calls;
    expect(tokenCall[0]).toEqual(new URL(UTS_TEST_MINT_URL));
    expect(tokenCall[1]).toMatchObject({
      method: 'POST',
      headers: { authorization: 'Bearer uts-sts-fixture' },
      body: JSON.stringify({
        account: DEFAULT_BENCHMARK_USER_ID,
        audience: KILO_API_AUDIENCE,
        scope: KILO_API_BENCHMARK_CATALOG_SCOPE,
      }),
    });
    expect(modelsCall[0]).toEqual(
      new URL(`http://localhost:3000/api/organizations/${DEFAULT_BENCHMARK_ORG_ID}/models`)
    );
    expect(modelsCall[1]).toMatchObject({
      headers: {
        authorization: `Bearer ${minted.access_token}`,
        'X-KiloCode-OrganizationId': DEFAULT_BENCHMARK_ORG_ID,
      },
    });
    expect(catalog.data.map(model => model.id)).toEqual([
      'candidate/model',
      'legacy/model',
      'text-image/model',
    ]);
  });

  it('uses the effective default identity instead of treating null organization as personal scope', async () => {
    const defaults = { ...config, benchmarkUserId: null, benchmarkOrgId: null };
    const identity = resolveBenchmarkIdentity(defaults);
    const fetch = catalogFetch();
    await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
    expect(fetch.mock.calls[0][1]?.body).toBe(
      JSON.stringify({
        account: identity.benchmarkUserId,
        audience: KILO_API_AUDIENCE,
        scope: KILO_API_BENCHMARK_CATALOG_SCOPE,
      })
    );
    const modelsInput = fetch.mock.calls[1][0];
    expect(modelsInput).toEqual(
      new URL(`http://localhost:3000/api/organizations/${identity.benchmarkOrgId}/models`)
    );
  });

  it('never falls back to a public catalog after authenticated admission fails', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json(utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE))
      )
      .mockResolvedValueOnce(new Response('private response body', { status: 403 }));
    await expect(
      fetchExecutableBenchmarkModelCatalog(env, resolveBenchmarkIdentity(config), fetch)
    ).rejects.toThrow('benchmark executable model catalog failed: HTTP 403');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('sends a caller-minted kilo-api token without minting again', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'candidate/model' }] }));
    await fetchExecutableBenchmarkModelCatalog(
      env,
      resolveBenchmarkIdentity(config),
      fetch,
      'minted-api-token'
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1]).toMatchObject({
      headers: { authorization: 'Bearer minted-api-token' },
    });
  });

  it('bypasses the cache for caller-minted tokens and does not cache their responses', async () => {
    const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(minted))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'cached/model' }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'caller/model' }] }));
    const identity = resolveBenchmarkIdentity(config);
    const primed = await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
    expect(primed.data.map(model => model.id)).toEqual(['cached/model']);
    const caller = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      fetch,
      'caller-minted-token'
    );
    expect(caller.data.map(model => model.id)).toEqual(['caller/model']);
    expect(fetch).toHaveBeenCalledTimes(3);
    const cached = await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
    expect(cached.data.map(model => model.id)).toEqual(['cached/model']);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('serves repeated calls from the catalog cache within the TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
      const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json(minted))
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'candidate/model' }] }));
      const identity = resolveBenchmarkIdentity(config);
      const first = await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
      const second = await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(second).toEqual(first);
      expect(second.data.map(model => model.id)).toEqual(['candidate/model']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refetches the catalog after the TTL expires while the bot token remains cached', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
      const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json(minted))
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'candidate/model' }] }))
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'candidate/model' }] }));
      const identity = resolveBenchmarkIdentity(config);
      await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
      expect(fetch).toHaveBeenCalledTimes(2);
      vi.setSystemTime(Date.now() + 60_001);
      await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(fetch.mock.calls[2][0]).toEqual(
        new URL(`/api/organizations/${DEFAULT_BENCHMARK_ORG_ID}/models`, env.KILO_CLI_API_URL)
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('reuses a cached token and catalog until the catalog TTL expires and a request answers 401, then re-mints once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
      const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
      const catalog = { data: [{ id: 'candidate/model' }] };
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json(minted))
        .mockResolvedValueOnce(Response.json(catalog))
        .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
        .mockResolvedValueOnce(Response.json(minted))
        .mockResolvedValueOnce(Response.json(catalog));
      const identity = resolveBenchmarkIdentity(config);
      await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
      await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
      expect(fetch).toHaveBeenCalledTimes(2);
      vi.setSystemTime(Date.now() + 60_001);
      await expect(fetchExecutableBenchmarkModelCatalog(env, identity, fetch)).rejects.toThrow(
        'HTTP 401'
      );
      expect(fetch).toHaveBeenCalledTimes(3);
      await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
      expect(fetch).toHaveBeenCalledTimes(5);
      expect(fetch.mock.calls[3][0]).toEqual(new URL(UTS_TEST_MINT_URL));
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not cache non-OK responses or parse failures', async () => {
    const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(minted))
      .mockResolvedValueOnce(new Response('forbidden', { status: 403 }))
      .mockResolvedValueOnce(Response.json({ data: 'not-an-array' }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'candidate/model' }] }));
    const identity = resolveBenchmarkIdentity(config);
    await expect(fetchExecutableBenchmarkModelCatalog(env, identity, fetch)).rejects.toThrow(
      'HTTP 403'
    );
    await expect(fetchExecutableBenchmarkModelCatalog(env, identity, fetch)).rejects.toThrow();
    const catalog = await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
    expect(catalog.data.map(model => model.id)).toEqual(['candidate/model']);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('fences in-flight fetches from repopulating the cache after invalidation', async () => {
    const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
    const catalog = { data: [{ id: 'candidate/model' }] };
    let releaseCatalog!: () => void;
    const catalogGate = new Promise<void>(resolve => {
      releaseCatalog = resolve;
    });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(minted))
      .mockImplementationOnce(async () => {
        await catalogGate;
        return Response.json(catalog);
      })
      .mockResolvedValueOnce(Response.json(catalog));
    const identity = resolveBenchmarkIdentity(config);
    const pending = fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    invalidateExecutableBenchmarkModelCatalogCache();
    releaseCatalog();
    await expect(pending).resolves.toMatchObject({ data: [{ id: 'candidate/model' }] });
    await expect(fetchExecutableBenchmarkModelCatalog(env, identity, fetch)).resolves.toMatchObject(
      {
        data: [{ id: 'candidate/model' }],
      }
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('fences an in-flight fetch from caching after a concurrent 401', async () => {
    const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
    const catalog = { data: [{ id: 'candidate/model' }] };
    let releaseCatalog!: () => void;
    const catalogGate = new Promise<void>(resolve => {
      releaseCatalog = resolve;
    });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(minted))
      .mockResolvedValueOnce(Response.json(catalog))
      .mockImplementationOnce(async () => {
        await catalogGate;
        return Response.json(catalog);
      })
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(Response.json(minted))
      .mockResolvedValueOnce(Response.json(catalog));
    const identity = resolveBenchmarkIdentity(config);
    await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
    expect(fetch).toHaveBeenCalledTimes(2);
    invalidateExecutableBenchmarkModelCatalogCache();
    const pending = fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    await expect(fetchExecutableBenchmarkModelCatalog(env, identity, fetch)).rejects.toThrow(
      'HTTP 401'
    );
    expect(fetch).toHaveBeenCalledTimes(4);
    releaseCatalog();
    await expect(pending).resolves.toMatchObject({ data: [{ id: 'candidate/model' }] });
    await expect(fetchExecutableBenchmarkModelCatalog(env, identity, fetch)).resolves.toMatchObject(
      {
        data: [{ id: 'candidate/model' }],
      }
    );
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(fetch.mock.calls[4][0]).toEqual(new URL(UTS_TEST_MINT_URL));
  });

  it('evicts the least recently used entry past the cache bound', async () => {
    const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
    const fetch = vi.fn<typeof globalThis.fetch>(async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.href === UTS_TEST_MINT_URL) return Response.json(minted);
      return Response.json({ data: [{ id: `candidate/model-${Number(url.port) - 3000}` }] });
    });
    const identity = resolveBenchmarkIdentity(config);
    const localUrl = (port: number) => {
      const url = new URL(env.KILO_CLI_API_URL);
      url.port = String(port);
      return url.origin;
    };
    for (let i = 0; i < 17; i += 1) {
      const result = await fetchExecutableBenchmarkModelCatalog(
        { ...env, KILO_CLI_API_URL: localUrl(3000 + i) },
        identity,
        fetch
      );
      expect(result.data.map(model => model.id)).toEqual([`candidate/model-${i}`]);
    }
    expect(fetch).toHaveBeenCalledTimes(18);
    const retained = await fetchExecutableBenchmarkModelCatalog(
      { ...env, KILO_CLI_API_URL: localUrl(3001) },
      identity,
      fetch
    );
    expect(retained.data.map(model => model.id)).toEqual(['candidate/model-1']);
    expect(fetch).toHaveBeenCalledTimes(18);
    const evicted = await fetchExecutableBenchmarkModelCatalog(
      { ...env, KILO_CLI_API_URL: localUrl(3000) },
      identity,
      fetch
    );
    expect(evicted.data.map(model => model.id)).toEqual(['candidate/model-0']);
    expect(fetch).toHaveBeenCalledTimes(19);
    const recentlyUsed = await fetchExecutableBenchmarkModelCatalog(
      { ...env, KILO_CLI_API_URL: localUrl(3001) },
      identity,
      fetch
    );
    expect(recentlyUsed.data.map(model => model.id)).toEqual(['candidate/model-1']);
    expect(fetch).toHaveBeenCalledTimes(19);
    const nextEvicted = await fetchExecutableBenchmarkModelCatalog(
      { ...env, KILO_CLI_API_URL: localUrl(3002) },
      identity,
      fetch
    );
    expect(nextEvicted.data.map(model => model.id)).toEqual(['candidate/model-2']);
    expect(fetch).toHaveBeenCalledTimes(20);
  });

  it('bypasses the cache when explicitly requested and leaves cached entries untouched', async () => {
    const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(minted))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'cached/model' }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'fresh/model' }] }));
    const identity = resolveBenchmarkIdentity(config);
    const primed = await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
    expect(primed.data.map(model => model.id)).toEqual(['cached/model']);
    const fresh = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      fetch,
      undefined,
      undefined,
      { bypassCache: true }
    );
    expect(fresh.data.map(model => model.id)).toEqual(['fresh/model']);
    expect(fetch).toHaveBeenCalledTimes(3);
    const cached = await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
    expect(cached.data.map(model => model.id)).toEqual(['cached/model']);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('refreshes a cached catalog that does not cover the requested models', async () => {
    const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(minted))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'cached/model' }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'new/model' }] }));
    const identity = resolveBenchmarkIdentity(config);
    await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
    const fresh = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      fetch,
      undefined,
      undefined,
      { requiredModelIds: ['new/model'] }
    );
    expect(fresh.data.map(model => model.id)).toEqual(['new/model']);
    expect(fetch).toHaveBeenCalledTimes(3);
    const cached = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      fetch,
      undefined,
      undefined,
      { requiredModelIds: ['new/model'] }
    );
    expect(cached.data.map(model => model.id)).toEqual(['new/model']);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('refreshes a cached catalog that lacks a requested variant', async () => {
    const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(minted))
      .mockResolvedValueOnce(
        Response.json({
          data: [
            {
              id: 'candidate/model',
              opencode: { variants: { low: { reasoning: { effort: 'low' } } } },
            },
          ],
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          data: [
            {
              id: 'candidate/model',
              opencode: {
                variants: {
                  low: { reasoning: { effort: 'low' } },
                  high: { reasoning: { effort: 'high' } },
                },
              },
            },
          ],
        })
      );
    const identity = resolveBenchmarkIdentity(config);
    await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
    const fresh = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      fetch,
      undefined,
      undefined,
      { requiredModelPairs: [{ model: 'candidate/model', variant: 'high' }] }
    );
    const variants = fresh.data[0]?.opencode?.variants;
    expect(variants && Object.keys(variants)).toEqual(['low', 'high']);
    expect(fetch).toHaveBeenCalledTimes(3);
    const cached = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      fetch,
      undefined,
      undefined,
      { requiredModelPairs: [{ model: 'candidate/model', variant: 'high' }] }
    );
    expect(cached.data).toEqual(fresh.data);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('refreshes a cached catalog whose alias target entry is missing', async () => {
    const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(minted))
      .mockResolvedValueOnce(
        Response.json({ data: [{ id: '~vendor/latest', alias_target: 'vendor/model' }] })
      )
      .mockResolvedValueOnce(
        Response.json({
          data: [
            { id: '~vendor/latest', alias_target: 'vendor/model' },
            { id: 'vendor/model', supported_parameters: ['tools'] },
          ],
        })
      );
    const identity = resolveBenchmarkIdentity(config);
    await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
    const fresh = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      fetch,
      undefined,
      undefined,
      { requiredModelIds: ['~vendor/latest'] }
    );
    expect(fresh.data.map(model => model.id)).toEqual(['~vendor/latest', 'vendor/model']);
    expect(fetch).toHaveBeenCalledTimes(3);
    const cached = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      fetch,
      undefined,
      undefined,
      { requiredModelIds: ['~vendor/latest'] }
    );
    expect(cached.data).toEqual(fresh.data);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('isolates cached catalogs by API URL and benchmark identity', async () => {
    const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
    const productionUrl = 'https://api.kilo.ai';
    const productionMinted = utsBotTokenAnswer(
      KILO_API_AUDIENCE,
      KILO_API_BENCHMARK_CATALOG_SCOPE,
      { iss: UTS_ENDPOINTS.production.issuer }
    );
    const fetch = vi.fn<typeof globalThis.fetch>(async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === UTS_BOT_TOKEN_PATH) {
        return Response.json(url.href === UTS_TEST_MINT_URL ? minted : productionMinted);
      }
      return Response.json({ data: [{ id: `candidate/model-${url.port || 'prod'}` }] });
    });
    const identity = resolveBenchmarkIdentity(config);
    const first = await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
    expect(first.data.map(model => model.id)).toEqual(['candidate/model-3000']);
    expect(fetch).toHaveBeenCalledTimes(2);
    const otherUrlEnv = { ...env, KILO_CLI_API_URL: productionUrl };
    const second = await fetchExecutableBenchmarkModelCatalog(otherUrlEnv, identity, fetch);
    expect(second.data.map(model => model.id)).toEqual(['candidate/model-prod']);
    expect(fetch).toHaveBeenCalledTimes(4);
    const cached = await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
    expect(cached.data.map(model => model.id)).toEqual(['candidate/model-3000']);
    expect(fetch).toHaveBeenCalledTimes(4);
    await expect(
      fetchExecutableBenchmarkModelCatalog(
        env,
        { ...identity, benchmarkOrgId: '00000000-0000-4000-8000-000000000002' },
        fetch
      )
    ).rejects.toThrow('Benchmark UTS bot identity does not match');
    await expect(
      fetchExecutableBenchmarkModelCatalog(
        env,
        { ...identity, benchmarkUserId: 'other-user' },
        fetch
      )
    ).rejects.toThrow('Benchmark UTS bot identity does not match');
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});
