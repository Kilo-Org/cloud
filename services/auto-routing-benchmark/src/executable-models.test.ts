import {
  BenchmarkConfigSchema,
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
  resolveBenchmarkIdentity,
} from '@kilocode/auto-routing-contracts';
import { KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { fetchExecutableBenchmarkModelCatalog } from './executable-models';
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
});
