import {
  BenchmarkConfigSchema,
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
  resolveBenchmarkIdentity,
} from '@kilocode/auto-routing-contracts';
import { KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE } from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EXECUTABLE_CATALOG_CACHE_MAX_ENTRIES,
  EXECUTABLE_CATALOG_CACHE_TTL_MS,
  fetchExecutableBenchmarkModelCatalog,
  invalidateExecutableBenchmarkModelCatalogCache,
} from './executable-models';
import { stsBinding } from './test-support/sts-bundle';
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

describe('executable benchmark catalog', () => {
  beforeEach(() => {
    invalidateExecutableBenchmarkModelCatalogCache();
  });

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

  it('reuses a cached token until the catalog answers 401, then re-mints once', async () => {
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
    await expect(fetchExecutableBenchmarkModelCatalog(env, identity, fetch)).rejects.toThrow(
      'HTTP 401'
    );
    expect(fetch).toHaveBeenCalledTimes(3);
    await fetchExecutableBenchmarkModelCatalog(env, identity, fetch);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(fetch.mock.calls[3][0]).toEqual(new URL(UTS_TEST_MINT_URL));
  });

  it('reuses a cached parsed catalog across calls with one fetch', async () => {
    const identity = resolveBenchmarkIdentity(config);
    const catalogFetch = vi.fn<typeof fetch>(async () =>
      Response.json({ data: [{ id: 'candidate/model' }] })
    );

    const first = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      catalogFetch,
      'minted-token',
      undefined,
      { cache: true }
    );
    const second = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      catalogFetch,
      'minted-token',
      undefined,
      { cache: true }
    );
    expect(second).toEqual(first);
    expect(catalogFetch).toHaveBeenCalledTimes(1);
  });

  it('expires a cached catalog after the TTL', async () => {
    const identity = resolveBenchmarkIdentity(config);
    const catalogFetch = vi.fn<typeof fetch>(async () =>
      Response.json({ data: [{ id: 'candidate/model' }] })
    );
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await fetchExecutableBenchmarkModelCatalog(env, identity, catalogFetch, 'minted', undefined, {
        cache: true,
      });
      nowSpy.mockReturnValue(now + EXECUTABLE_CATALOG_CACHE_TTL_MS + 1);
      await fetchExecutableBenchmarkModelCatalog(env, identity, catalogFetch, 'minted', undefined, {
        cache: true,
      });
      expect(catalogFetch).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('bounds the catalog cache and evicts the oldest entry', async () => {
    const catalogFetch = vi.fn<typeof fetch>(async () =>
      Response.json({ data: [{ id: 'candidate/model' }] })
    );
    const identities = Array.from({ length: EXECUTABLE_CATALOG_CACHE_MAX_ENTRIES + 1 }, (_, i) => ({
      benchmarkUserId: 'bot-internal-user-1',
      benchmarkOrgId: `org-${i}`,
    }));
    for (const identity of identities) {
      await fetchExecutableBenchmarkModelCatalog(env, identity, catalogFetch, 'minted', undefined, {
        cache: true,
      });
    }
    expect(catalogFetch).toHaveBeenCalledTimes(EXECUTABLE_CATALOG_CACHE_MAX_ENTRIES + 1);
    await fetchExecutableBenchmarkModelCatalog(
      env,
      identities[0]!,
      catalogFetch,
      'minted',
      undefined,
      { cache: true }
    );
    expect(catalogFetch).toHaveBeenCalledTimes(EXECUTABLE_CATALOG_CACHE_MAX_ENTRIES + 2);
  });

  it('partitions the catalog cache by destination, identity, credential context and fetch', async () => {
    const identity = resolveBenchmarkIdentity(config);
    const catalogFetch = vi.fn<typeof fetch>(async () =>
      Response.json({ data: [{ id: 'candidate/model' }] })
    );
    const ctx = { waitUntil: (_promise: Promise<unknown>) => {} };
    const otherFetch = vi.fn<typeof fetch>(async () =>
      Response.json({ data: [{ id: 'candidate/model' }] })
    );
    const read = (
      overrides: Record<string, unknown> = {},
      overridesIdentity = identity,
      fetchImpl = catalogFetch,
      context: { waitUntil: (promise: Promise<unknown>) => void } | undefined = undefined
    ) =>
      fetchExecutableBenchmarkModelCatalog(
        { ...env, ...overrides } as typeof env,
        overridesIdentity,
        fetchImpl,
        'minted',
        context,
        { cache: true }
      );

    await read();
    await read();
    expect(catalogFetch).toHaveBeenCalledTimes(1);
    await read({ KILO_CLI_API_URL: 'https://example.test' });
    expect(catalogFetch).toHaveBeenCalledTimes(2);
    await read({}, { ...identity, benchmarkOrgId: 'other-org' });
    expect(catalogFetch).toHaveBeenCalledTimes(3);
    await read({}, identity, catalogFetch, ctx);
    expect(catalogFetch).toHaveBeenCalledTimes(4);
    await read({ STS: stsBinding({}) });
    expect(catalogFetch).toHaveBeenCalledTimes(5);
    await read({}, identity, otherFetch);
    expect(catalogFetch).toHaveBeenCalledTimes(5);
    expect(otherFetch).toHaveBeenCalledTimes(1);
  });

  it('does not cache failed or malformed catalog loads', async () => {
    const identity = resolveBenchmarkIdentity(config);
    const catalogFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ not: 'a catalog' }))
      .mockImplementation(async () => Response.json({ data: [{ id: 'candidate/model' }] }));

    await expect(
      fetchExecutableBenchmarkModelCatalog(env, identity, catalogFetch, 'minted', undefined, {
        cache: true,
      })
    ).rejects.toThrow('HTTP 503');
    await expect(
      fetchExecutableBenchmarkModelCatalog(env, identity, catalogFetch, 'minted', undefined, {
        cache: true,
      })
    ).rejects.toThrow();
    const catalog = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      catalogFetch,
      'minted',
      undefined,
      { cache: true }
    );
    await fetchExecutableBenchmarkModelCatalog(env, identity, catalogFetch, 'minted', undefined, {
      cache: true,
    });
    expect(catalog.data.map(model => model.id)).toEqual(['candidate/model']);
    expect(catalogFetch).toHaveBeenCalledTimes(3);
  });

  it('refreshes before a cached decision and replaces the cached catalog', async () => {
    const identity = resolveBenchmarkIdentity(config);
    const catalogFetch = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => Response.json({ data: [{ id: 'old/model' }] }))
      .mockImplementationOnce(async () => Response.json({ data: [{ id: 'new/model' }] }));

    const cached = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      catalogFetch,
      'minted',
      undefined,
      { cache: true }
    );
    expect(cached.data.map(model => model.id)).toEqual(['old/model']);
    const refreshed = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      catalogFetch,
      'minted',
      undefined,
      { cache: true, refresh: true }
    );
    expect(refreshed.data.map(model => model.id)).toEqual(['new/model']);
    const later = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      catalogFetch,
      'minted',
      undefined,
      { cache: true }
    );
    expect(later.data.map(model => model.id)).toEqual(['new/model']);
    expect(catalogFetch).toHaveBeenCalledTimes(2);
  });

  it('keeps the previous cached catalog when a refresh fetch fails', async () => {
    const identity = resolveBenchmarkIdentity(config);
    const catalogFetch = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => Response.json({ data: [{ id: 'old/model' }] }))
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }));

    await fetchExecutableBenchmarkModelCatalog(env, identity, catalogFetch, 'minted', undefined, {
      cache: true,
    });
    await expect(
      fetchExecutableBenchmarkModelCatalog(env, identity, catalogFetch, 'minted', undefined, {
        cache: true,
        refresh: true,
      })
    ).rejects.toThrow('HTTP 503');
    const later = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      catalogFetch,
      'minted',
      undefined,
      { cache: true }
    );
    expect(later.data.map(model => model.id)).toEqual(['old/model']);
    expect(catalogFetch).toHaveBeenCalledTimes(2);
  });

  it('fences an in-flight catalog fill on explicit invalidation', async () => {
    const identity = resolveBenchmarkIdentity(config);
    const deferred = Promise.withResolvers<Response>();
    let calls = 0;
    const catalogFetch = vi.fn<typeof fetch>(() => {
      calls += 1;
      return calls === 1
        ? deferred.promise
        : Promise.resolve(Response.json({ data: [{ id: 'new/model' }] }));
    });

    const pending = fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      catalogFetch,
      'minted',
      undefined,
      { cache: true }
    );
    invalidateExecutableBenchmarkModelCatalogCache();
    deferred.resolve(Response.json({ data: [{ id: 'old/model' }] }));
    const first = await pending;
    expect(first.data.map(model => model.id)).toEqual(['old/model']);
    const second = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      catalogFetch,
      'minted',
      undefined,
      { cache: true }
    );
    expect(second.data.map(model => model.id)).toEqual(['new/model']);
    expect(catalogFetch).toHaveBeenCalledTimes(2);
  });

  it('fences an older in-flight fill from overwriting a newer refresh', async () => {
    const identity = resolveBenchmarkIdentity(config);
    const deferred = Promise.withResolvers<Response>();
    let calls = 0;
    const catalogFetch = vi.fn<typeof fetch>(() => {
      calls += 1;
      return calls === 1
        ? deferred.promise
        : Promise.resolve(Response.json({ data: [{ id: 'new/model' }] }));
    });

    const older = fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      catalogFetch,
      'minted',
      undefined,
      { cache: true }
    );
    const refreshed = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      catalogFetch,
      'minted',
      undefined,
      { cache: true, refresh: true }
    );
    expect(refreshed.data.map(model => model.id)).toEqual(['new/model']);
    deferred.resolve(Response.json({ data: [{ id: 'old/model' }] }));
    const stale = await older;
    expect(stale.data.map(model => model.id)).toEqual(['old/model']);
    const later = await fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      catalogFetch,
      'minted',
      undefined,
      { cache: true }
    );
    expect(later.data.map(model => model.id)).toEqual(['new/model']);
    expect(catalogFetch).toHaveBeenCalledTimes(2);
  });

  it('never shares an in-flight fetch-backed promise between concurrent callers', async () => {
    const identity = resolveBenchmarkIdentity(config);
    const deferreds = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
    let calls = 0;
    const catalogFetch = vi.fn<typeof fetch>(() => {
      const deferred = deferreds[calls];
      calls += 1;
      if (!deferred) throw new Error('unexpected third fetch');
      return deferred.promise;
    });

    const first = fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      catalogFetch,
      'minted',
      undefined,
      { cache: true }
    );
    const second = fetchExecutableBenchmarkModelCatalog(
      env,
      identity,
      catalogFetch,
      'minted',
      undefined,
      { cache: true }
    );
    expect(catalogFetch).toHaveBeenCalledTimes(2);
    deferreds[0]!.resolve(Response.json({ data: [{ id: 'first/model' }] }));
    deferreds[1]!.resolve(Response.json({ data: [{ id: 'second/model' }] }));
    const [a, b] = await Promise.all([first, second]);
    expect(a.data.map(model => model.id)).toEqual(['first/model']);
    expect(b.data.map(model => model.id)).toEqual(['second/model']);
  });
});
