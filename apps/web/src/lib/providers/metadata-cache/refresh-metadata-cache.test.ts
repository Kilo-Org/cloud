import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { eq, inArray } from 'drizzle-orm';
import { ai_gateway_metadata_cache, modelsByProvider } from '@kilocode/db/schema';
import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import {
  openRouterModelsMetadataSource,
  openRouterTranscriptionModelsMetadataSource,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { openRouterEmbeddingModelsMetadataSource } from '@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models';
import { openAiServedModelsMetadataSource } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/served-models';
import { mockOpenRouterModels } from '@kilocode/web-shared/tests/helpers/openrouter-models.helper';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import {
  gatewayModelEndpointsSource,
  openRouterGatewayModelsSource,
  vercelGatewayModelsSource,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { providerModelsWithLatestAliases } from '@/tests/fixtures/openrouter-provider-models-with-aliases';
import {
  getExistingProviderSlugs,
  invalidateProviderSlugsCache,
  openRouterProvidersSource,
} from '@/lib/providers/openrouter/sync-providers';
import { openRouterZdrSource } from '@/lib/providers/openrouter/endpoint-retention';
import { openRouterProviderModelsSource } from '@/lib/providers/openrouter/fetch-provider-models';
import {
  modelsDevCatalogSource,
  modelsDevPricingSource,
} from '@/lib/providers/direct-byok/models-dev';
import { METADATA_CACHE_VALIDATORS_REDIS_KEY } from '@kilocode/web-shared/lib/redis-keys';
import {
  findStaleMetadataCacheSources,
  METADATA_CACHE_FRESH_FOR_MS,
  METADATA_CACHE_STALE_AFTER_MS,
  refreshMetadataCache,
} from './refresh-metadata-cache';

const mockRedisStore = new Map<string, string>();
let mockRedisShouldFail = false;
const mockRedis = {
  get: jest.fn(async (key: string) => {
    if (mockRedisShouldFail) throw new Error('redis unavailable');
    return mockRedisStore.get(key) ?? null;
  }),
  set: jest.fn(async (key: string, value: string, _options?: { ex?: number }) => {
    if (mockRedisShouldFail) throw new Error('redis unavailable');
    mockRedisStore.set(key, value);
    return 'OK';
  }),
};

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: jest.fn(async () => mockRedis),
}));

const PROVIDER_MODELS_URL_PREFIX = 'https://openrouter.ai/api/frontend/v1/models/find?';
const MODEL_ENDPOINTS_URL_PATTERN = /\/models\/.+\/endpoints$/;
const REFRESH_BUDGET_MS = 180_000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

let responses: Map<string, () => Response>;
let fetchSpy: jest.SpiedFunction<typeof fetch>;
let warnSpy: jest.SpiedFunction<typeof console.warn>;

function staleWarnings() {
  return warnSpy.mock.calls
    .map(([message]) => String(message))
    .filter(message => message.includes('more than a day out of date'));
}

function respond(url: string, response: () => Response) {
  responses.set(url, response);
}

function provider(name: string) {
  return {
    name,
    displayName: name,
    slug: name.toLowerCase(),
    dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
  };
}

function providers(count: number, prefix = 'Provider') {
  return Array.from({ length: count }, (_, index) => provider(`${prefix} ${index}`));
}

function catalogModels() {
  return {
    data: Array.from({ length: 100 }, (_, index) => ({
      ...mockOpenRouterModels.data[0],
      id: `vendor/model-${index}`,
    })),
  };
}

function gatewayModelIds(prefix = 'vendor') {
  return Array.from({ length: 100 }, (_, index) => `${prefix}/model-${index}`);
}

function gatewayModelsForIds(ids: string[]) {
  return { data: ids.map((id, index) => ({ id, name: `Model ${index}` })) };
}

function gatewayModels(prefix = 'vendor') {
  return gatewayModelsForIds(gatewayModelIds(prefix));
}

function openRouterEndpointsUrl(modelId: string) {
  return gatewayModelEndpointsSource(OPENROUTER, modelId).url;
}

function vercelEndpointsUrl(modelId: string) {
  return gatewayModelEndpointsSource(VERCEL_AI_GATEWAY, modelId).url;
}

function modelsDevCatalog() {
  return Object.fromEntries(
    Array.from({ length: 10 }, (_, index) => [`provider-${index}`, { models: {} }])
  );
}

function hoursAgo(hours: number) {
  return new Date(Date.now() - hours * HOUR_MS).toISOString();
}

async function storeRow(url: string, data: unknown, updatedAt: string) {
  await db.insert(ai_gateway_metadata_cache).values({ url, data, updated_at: updatedAt });
}

async function readRow(url: string) {
  const [row] = await db
    .select()
    .from(ai_gateway_metadata_cache)
    .where(eq(ai_gateway_metadata_cache.url, url));
  return row;
}

function seedValidators(
  entries: Record<string, { version: string; etag?: string; lastModified?: string }>
) {
  mockRedisStore.set(METADATA_CACHE_VALIDATORS_REDIS_KEY, JSON.stringify(entries));
}

function storedValidators(): Record<
  string,
  { version: string; etag?: string; lastModified?: string }
> {
  const raw = mockRedisStore.get(METADATA_CACHE_VALIDATORS_REDIS_KEY);
  return raw ? JSON.parse(raw) : {};
}

function fetchCallsFor(url: string) {
  return fetchSpy.mock.calls.filter(([input]) => String(input) === url);
}

function fetchHeadersFor(url: string) {
  const [call] = fetchCallsFor(url);
  if (!call) throw new Error(`no fetch for ${url}`);
  return new Headers(call[1]?.headers);
}

function fetchedUrls() {
  return fetchSpy.mock.calls.map(([input]) => String(input));
}

function fetchedEndpointsUrls(gatewayApiUrl: string) {
  return fetchedUrls().filter(
    url => url.startsWith(`${gatewayApiUrl}/models/`) && MODEL_ENDPOINTS_URL_PATTERN.test(url)
  );
}

function interceptUpdateBeforeExecution(runBeforeUpdate: () => Promise<void>) {
  // oxlint-disable-next-line drizzle/enforce-update-with-where -- test spy on db.update
  const originalUpdate = db.update.bind(db);
  const updateSpy = jest.spyOn(db, 'update').mockImplementation(((table: unknown) => {
    const query = (originalUpdate as unknown as (table: unknown) => unknown)(table) as {
      set: (...args: unknown[]) => unknown;
    };
    return new Proxy(query, {
      get(target, property) {
        if (property === 'set') {
          return (...args: unknown[]) => {
            const setQuery = target.set(...args) as { where: (...wargs: unknown[]) => unknown };
            return new Proxy(setQuery, {
              get(setTarget, setProperty) {
                if (setProperty === 'where') {
                  return (...wargs: unknown[]) => {
                    const whereQuery = setTarget.where(...wargs) as {
                      [key: string]: unknown;
                    };
                    return new Proxy(whereQuery, {
                      get(whereTarget, whereProperty) {
                        if (whereProperty === 'returning') {
                          return async (...rargs: unknown[]) => {
                            await runBeforeUpdate();
                            const returning = whereTarget.returning as (
                              ...args: unknown[]
                            ) => unknown;
                            return returning.apply(whereTarget, rargs);
                          };
                        }
                        const value = Reflect.get(whereTarget, whereProperty, whereTarget);
                        return typeof value === 'function' ? value.bind(whereTarget) : value;
                      },
                    });
                  };
                }
                const value = Reflect.get(setTarget, setProperty, setTarget);
                return typeof value === 'function' ? value.bind(setTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }) as unknown as typeof db.update);
  return { originalUpdate, updateSpy };
}

beforeEach(async () => {
  invalidateProviderSlugsCache();
  await db.delete(ai_gateway_metadata_cache).where(sql`true`);
  await db.delete(modelsByProvider).where(sql`true`);
  mockRedisStore.clear();
  mockRedisShouldFail = false;
  mockRedis.get.mockClear();
  mockRedis.set.mockClear();
  responses = new Map([
    [openAiServedModelsMetadataSource.url, () => Response.json({ data: [{ id: 'gpt-test' }] })],
    [openRouterModelsMetadataSource.url, () => Response.json(catalogModels())],
    [
      openRouterEmbeddingModelsMetadataSource.url,
      () => Response.json({ data: [{ id: 'vendor/embedding-1', name: 'Embedding 1' }] }),
    ],
    [
      openRouterTranscriptionModelsMetadataSource.url,
      () => Response.json({ data: mockOpenRouterModels.data.slice(0, 1) }),
    ],
    [openRouterGatewayModelsSource.url, () => Response.json(gatewayModels())],
    [vercelGatewayModelsSource.url, () => Response.json(gatewayModels())],
    [openRouterProvidersSource.url, () => Response.json({ data: providers(10) })],
    [
      openRouterZdrSource.url,
      () =>
        Response.json({
          data: gatewayModelIds().map(model_id => ({
            model_id,
            tag: 'vendor',
            safety_retention: false,
          })),
        }),
    ],
    [modelsDevCatalogSource.url, () => Response.json(modelsDevCatalog())],
    [modelsDevPricingSource.url, () => Response.json(modelsDevCatalog())],
  ]);
  fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input);
    const response = responses.get(url);
    if (response) return response();
    if (url.startsWith(PROVIDER_MODELS_URL_PREFIX)) {
      return Response.json({ data: { models: [] } });
    }
    if (MODEL_ENDPOINTS_URL_PATTERN.test(url)) {
      return Response.json({ data: { endpoints: [] } });
    }
    return Response.json({ data: [{ id: 'vendor/model' }] });
  });
  jest.spyOn(console, 'error').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('refreshMetadataCache', () => {
  it('does not log a credential echoed by metadata transport errors', async () => {
    const url = openRouterGatewayModelsSource.url;
    respond(url, () => {
      throw new Error('synthetic-credential-marker', {
        cause: new Error('synthetic-credential-marker'),
      });
    });

    await refreshMetadataCache();

    expect(console.error).toHaveBeenCalledWith(`[refresh-metadata-cache] refreshing ${url} failed`);
    expect(jest.mocked(console.error).mock.calls.flat().map(String).join()).not.toContain(
      'synthetic-credential-marker'
    );
  });

  it('stores every fetched body once and bumps updated_at', async () => {
    const oldUpdatedAt = '2020-01-01T00:00:00.000Z';
    const catalog = { ...modelsDevCatalog(), openrouter: { models: {} } };
    await storeRow(modelsDevCatalogSource.url, { previous: true }, oldUpdatedAt);
    respond(modelsDevCatalogSource.url, () => Response.json(catalog));

    const summary = await refreshMetadataCache();

    const row = await readRow(modelsDevCatalogSource.url);
    expect(row.data).toEqual(catalog);
    expect(new Date(row.updated_at).getTime()).toBeGreaterThan(Date.parse(oldUpdatedAt));
    const rows = await db
      .select({ url: ai_gateway_metadata_cache.url })
      .from(ai_gateway_metadata_cache);
    expect(rows.map(stored => stored.url).sort()).toEqual([...new Set(fetchedUrls())].sort());
    expect(summary).toEqual({
      source_count: fetchedUrls().length,
      failed_count: 0,
      stale_count: 0,
    });
    expect(staleWarnings()).toEqual([]);
  });

  it('invalidates cached provider slugs when the OpenRouter provider list is refreshed', async () => {
    await db.insert(modelsByProvider).values({
      data: {
        providers: [],
        total_providers: 0,
        total_models: 0,
        generated_at: '2026-12-24T00:00:00.000Z',
      },
    });
    await storeRow(openRouterProvidersSource.url, { data: providers(10) }, hoursAgo(1));
    const initial = await getExistingProviderSlugs();
    expect(initial).toEqual(Array.from({ length: 10 }, (_, index) => `provider ${index}`));

    respond(openRouterProvidersSource.url, () =>
      Response.json({ data: providers(10, 'Refreshed') })
    );

    await refreshMetadataCache({ skipFresh: true });

    const refreshed = await getExistingProviderSlugs();
    expect(refreshed).toEqual(Array.from({ length: 10 }, (_, index) => `refreshed ${index}`));
  });

  it('stores the refreshed OpenRouter embedding inventory, including additions and removals', async () => {
    const existing = {
      data: [
        { id: 'vendor/embedding-1', name: 'Embedding 1' },
        { id: 'vendor/removed-embedding', name: 'Removed Embedding' },
      ],
    };
    const refreshed = {
      data: [
        { id: 'vendor/embedding-1', name: 'Embedding 1' },
        { id: 'vendor/added-embedding', name: 'Added Embedding' },
      ],
    };
    await storeRow(openRouterEmbeddingModelsMetadataSource.url, existing, hoursAgo(1));
    respond(openRouterEmbeddingModelsMetadataSource.url, () => Response.json(refreshed));

    const summary = await refreshMetadataCache();

    expect(fetchedUrls()).toContain(openRouterEmbeddingModelsMetadataSource.url);
    const stored = await readRow(openRouterEmbeddingModelsMetadataSource.url);
    expect(stored?.data).toEqual(refreshed);
    const storedIds = openRouterEmbeddingModelsMetadataSource
      .parse(stored?.data)
      .data.map(model => model.id);
    expect(storedIds).toContain('vendor/added-embedding');
    expect(storedIds).not.toContain('vendor/removed-embedding');
    expect(summary).toMatchObject({ failed_count: 0, stale_count: 0 });
  });

  it.each([
    ['an HTTP error', () => new Response(null, { status: 503, statusText: 'Unavailable' })],
    ['a response rejected by the source parser', () => Response.json({ data: [{ id: 'bad' }] })],
  ])(
    'preserves the stored embedding inventory when the upstream returns %s',
    async (_label, response) => {
      const existing = {
        data: [{ id: 'vendor/stored-embedding', name: 'Stored Embedding' }],
      };
      await storeRow(openRouterEmbeddingModelsMetadataSource.url, existing, hoursAgo(1));
      const before = await readRow(openRouterEmbeddingModelsMetadataSource.url);
      respond(openRouterEmbeddingModelsMetadataSource.url, response);

      const summary = await refreshMetadataCache();

      expect(await readRow(openRouterEmbeddingModelsMetadataSource.url)).toEqual(before);
      expect(summary).toMatchObject({ failed_count: 1, stale_count: 0 });
    }
  );

  it.each([
    ['an error status', () => new Response(null, { status: 503, statusText: 'Unavailable' })],
    ['a body that does not parse', () => Response.json({ data: 'not-a-list' })],
    ['a suspiciously short list', () => Response.json({ data: [] })],
    [
      'a NUL character, which jsonb cannot store',
      () =>
        Response.json({
          data: catalogModels().data.map(model => ({ ...model, name: 'bad\u0000name' })),
        }),
    ],
  ])('keeps the stored row untouched when the source returns %s', async (_label, response) => {
    await storeRow(openRouterModelsMetadataSource.url, { data: [] }, hoursAgo(1));
    const before = await readRow(openRouterModelsMetadataSource.url);
    respond(openRouterModelsMetadataSource.url, response);

    const summary = await refreshMetadataCache();

    expect(await readRow(openRouterModelsMetadataSource.url)).toEqual(before);
    expect(summary).toMatchObject({ failed_count: 1, stale_count: 0 });
    expect(staleWarnings()).toEqual([]);
  });

  it('keeps an unchanged body and still bumps updated_at', async () => {
    const oldUpdatedAt = '2020-01-01T00:00:00.000Z';
    await storeRow(modelsDevCatalogSource.url, modelsDevCatalog(), oldUpdatedAt);

    await refreshMetadataCache();

    const row = await readRow(modelsDevCatalogSource.url);
    expect(row.data).toEqual(modelsDevCatalog());
    expect(new Date(row.updated_at).getTime()).toBeGreaterThan(Date.parse(oldUpdatedAt));
  });

  it('stops later phases when the first database batch write fails', async () => {
    const insert = db.insert.bind(db);
    let insertCalls = 0;
    jest.spyOn(db, 'insert').mockImplementation(table => {
      insertCalls += 1;
      if (insertCalls === 1) throw new Error('write failed');
      return insert(table);
    });

    await expect(refreshMetadataCache()).rejects.toThrow('write failed');

    const rows = await db
      .select({ url: ai_gateway_metadata_cache.url })
      .from(ai_gateway_metadata_cache);
    expect(rows).toHaveLength(0);
    expect(fetchedUrls().some(url => url.startsWith(PROVIDER_MODELS_URL_PREFIX))).toBe(false);
    expect(staleWarnings()).toEqual([]);
  });

  it('settles every other queued batch write in the phase before rethrowing a write error', async () => {
    const names = Array.from({ length: 120 }, (_, index) => `Provider ${index}`);
    respond(openRouterProvidersSource.url, () => Response.json({ data: names.map(provider) }));
    const insert = db.insert.bind(db);
    let insertCalls = 0;
    jest.spyOn(db, 'insert').mockImplementation(table => {
      insertCalls += 1;
      if (insertCalls === 2) throw new Error('batch write failed');
      return insert(table);
    });

    await expect(refreshMetadataCache()).rejects.toThrow('batch write failed');

    const rows = await db
      .select({ url: ai_gateway_metadata_cache.url })
      .from(ai_gateway_metadata_cache);
    const providerModelRows = rows.filter(row => row.url.startsWith(PROVIDER_MODELS_URL_PREFIX));
    // 120 provider-model sources split into 50/50/20 batches; the failed batch leaves 70 stored.
    expect(providerModelRows).toHaveLength(70);
    expect(fetchedUrls().some(url => MODEL_ENDPOINTS_URL_PATTERN.test(url))).toBe(false);
  });

  it('writes refreshed sources in bounded multi-row upsert batches', async () => {
    const insert = db.insert.bind(db);
    let insertCalls = 0;
    jest.spyOn(db, 'insert').mockImplementation(table => {
      insertCalls += 1;
      return insert(table);
    });

    const summary = await refreshMetadataCache();

    const uniqueFetched = new Set(fetchedUrls()).size;
    expect(summary.failed_count).toBe(0);
    expect(insertCalls).toBeGreaterThan(1);
    expect(insertCalls * 10).toBeLessThanOrEqual(uniqueFetched);
  });

  it('refreshes the model list of each fetched provider', async () => {
    respond(openRouterProvidersSource.url, () =>
      Response.json({ data: [provider('OpenAI'), provider('Amazon Bedrock'), ...providers(8)] })
    );

    await refreshMetadataCache();

    for (const name of ['OpenAI', 'Amazon Bedrock']) {
      const row = await readRow(openRouterProviderModelsSource(name).url);
      expect(row?.data).toEqual({ data: { models: [] } });
    }
  });

  it('refreshes a provider model list that contains latest aliases without a updated_at', async () => {
    const source = openRouterProviderModelsSource('Together');
    respond(source.url, () => Response.json(providerModelsWithLatestAliases));
    respond(openRouterProvidersSource.url, () =>
      Response.json({ data: [provider('Together'), ...providers(9)] })
    );

    const summary = await refreshMetadataCache();

    const row = await readRow(source.url);
    expect(row?.data).toEqual(providerModelsWithLatestAliases);
    expect(source.parse(row?.data).map(model => model.slug)).toEqual(['moonshotai/kimi-k2.6']);
    expect(summary).toMatchObject({ failed_count: 0, stale_count: 0 });
  });

  it('refreshes provider model lists from the stored providers list when the live list fails', async () => {
    await storeRow(openRouterProvidersSource.url, providers(10, 'Stored'), hoursAgo(1));
    respond(openRouterProvidersSource.url, () => new Response(null, { status: 503 }));

    const summary = await refreshMetadataCache();

    expect(fetchedUrls()).toContain(openRouterProviderModelsSource('Stored 0').url);
    expect(fetchedUrls().filter(url => url.startsWith(PROVIDER_MODELS_URL_PREFIX))).toHaveLength(
      10
    );
    expect(summary).toMatchObject({ failed_count: 1, stale_count: 0 });
  });

  it('refreshes sources without a row first, then the oldest rows', async () => {
    await storeRow(modelsDevCatalogSource.url, modelsDevCatalog(), hoursAgo(1));
    await storeRow(openRouterModelsMetadataSource.url, catalogModels(), hoursAgo(48));

    await refreshMetadataCache();

    const urls = fetchedUrls().filter(
      url => !url.startsWith(PROVIDER_MODELS_URL_PREFIX) && !MODEL_ENDPOINTS_URL_PATTERN.test(url)
    );
    // The two stored sources are the only ones with a row, and both are scheduled after the
    // never-stored sources; concurrent fetching does not order the two relative to each other.
    expect(urls.slice(-2).toSorted()).toEqual(
      [modelsDevCatalogSource.url, openRouterModelsMetadataSource.url].toSorted()
    );
  });

  it('warns only about failed sources last stored over a day ago or never stored', async () => {
    const staleUpdatedAt = new Date(Date.now() - 2 * DAY_MS).toISOString();
    await storeRow(openRouterModelsMetadataSource.url, { data: [] }, staleUpdatedAt);
    await storeRow(openRouterGatewayModelsSource.url, { data: [] }, hoursAgo(1));
    for (const url of [
      openRouterModelsMetadataSource.url,
      openRouterGatewayModelsSource.url,
      modelsDevCatalogSource.url,
    ]) {
      respond(url, () => new Response(null, { status: 503 }));
    }

    const summary = await refreshMetadataCache();

    expect(summary).toMatchObject({ failed_count: 3, stale_count: 2 });
    const [warning, ...otherWarnings] = staleWarnings();
    expect(otherWarnings).toEqual([]);
    expect(warning).toContain('2 sources failed to refresh');
    expect(warning).toContain(
      `${openRouterModelsMetadataSource.url} (last updated ${new Date(staleUpdatedAt).toISOString()})`
    );
    expect(warning).toContain(`${modelsDevCatalogSource.url} (last updated never)`);
    expect(warning).not.toContain(openRouterGatewayModelsSource.url);
  });

  it('refreshes the endpoints of every model in both stored gateway lists, oldest first', async () => {
    await storeRow(
      openRouterEndpointsUrl('vendor/model-3'),
      { data: { endpoints: [] } },
      hoursAgo(1)
    );
    await storeRow(
      openRouterEndpointsUrl('vendor/model-5'),
      { data: { endpoints: [] } },
      hoursAgo(48)
    );
    respond(vercelEndpointsUrl('vendor/model-0'), () =>
      Response.json({ data: { endpoints: [{ provider_name: 'test' }] } })
    );

    const summary = await refreshMetadataCache();

    const openRouterUrls = fetchedEndpointsUrls(OPENROUTER.apiUrl);
    expect(openRouterUrls.toSorted()).toEqual(gatewayModelIds().map(openRouterEndpointsUrl).sort());
    expect(openRouterUrls.at(-1)).toBe(openRouterEndpointsUrl('vendor/model-3'));
    expect(openRouterUrls.at(-2)).toBe(openRouterEndpointsUrl('vendor/model-5'));
    expect(fetchedEndpointsUrls(VERCEL_AI_GATEWAY.apiUrl).toSorted()).toEqual(
      gatewayModelIds().map(vercelEndpointsUrl).sort()
    );
    expect((await readRow(vercelEndpointsUrl('vendor/model-0'))).data).toEqual({
      data: { endpoints: [{ provider_name: 'test' }] },
    });
    expect(summary).toEqual({
      source_count: fetchedUrls().length,
      failed_count: 0,
      stale_count: 0,
    });
  });

  it('stores a missing endpoints resource without counting it as failed', async () => {
    respond(openRouterEndpointsUrl('vendor/model-4'), () => new Response(null, { status: 404 }));

    const summary = await refreshMetadataCache();

    expect((await readRow(openRouterEndpointsUrl('vendor/model-4'))).data).toEqual({
      status: 404,
    });
    expect(summary).toMatchObject({ failed_count: 0, stale_count: 0 });
    expect(staleWarnings()).toEqual([]);
  });

  it('warns only about failed endpoints sources stored over a day ago', async () => {
    const staleUrl = openRouterEndpointsUrl('vendor/model-1');
    const neverStoredUrl = openRouterEndpointsUrl('vendor/model-2');
    const staleUpdatedAt = new Date(Date.now() - 2 * DAY_MS).toISOString();
    await storeRow(
      staleUrl,
      { data: { endpoints: [{ provider_name: 'stored' }] } },
      staleUpdatedAt
    );
    const before = await readRow(staleUrl);
    for (const url of [staleUrl, neverStoredUrl]) {
      respond(url, () => new Response(null, { status: 503 }));
    }

    const summary = await refreshMetadataCache();

    expect(await readRow(staleUrl)).toEqual(before);
    expect(await readRow(neverStoredUrl)).toBeUndefined();
    expect(summary).toMatchObject({ failed_count: 2, stale_count: 1 });
    const [warning, ...otherWarnings] = staleWarnings();
    expect(otherWarnings).toEqual([]);
    expect(warning).toContain('1 source failed to refresh');
    expect(warning).toContain(staleUrl);
    expect(warning).not.toContain(neverStoredUrl);
  });

  it('refreshes model endpoints from the stored gateway list when the live list fails', async () => {
    await storeRow(vercelGatewayModelsSource.url, gatewayModels('stored'), hoursAgo(1));
    respond(vercelGatewayModelsSource.url, () => new Response(null, { status: 503 }));

    const summary = await refreshMetadataCache();

    expect(fetchedEndpointsUrls(VERCEL_AI_GATEWAY.apiUrl).toSorted()).toEqual(
      gatewayModelIds('stored').map(vercelEndpointsUrl).sort()
    );
    expect(summary).toMatchObject({ failed_count: 1, stale_count: 0 });
  });

  it('stops refreshing model endpoints once the run budget is spent', async () => {
    const budget = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    jest
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(ms => (ms === REFRESH_BUDGET_MS ? budget.signal : timeout(ms)));
    const fetchResponse = fetchSpy.getMockImplementation();
    fetchSpy.mockImplementation(async (input, init) => {
      if (MODEL_ENDPOINTS_URL_PATTERN.test(String(input))) budget.abort();
      if (!fetchResponse) throw new Error('fetch mock is missing');
      return fetchResponse(input, init);
    });

    const summary = await refreshMetadataCache();

    const endpointsUrls = fetchedUrls().filter(url => MODEL_ENDPOINTS_URL_PATTERN.test(url));
    expect(endpointsUrls).toHaveLength(1);
    expect(summary).toMatchObject({ failed_count: 199, stale_count: 0 });
    expect(staleWarnings()).toEqual([]);
  });

  it('starts model endpoint fetches from the stored gateway lists while provider-model work is held open', async () => {
    await storeRow(openRouterGatewayModelsSource.url, gatewayModels(), hoursAgo(1));
    await storeRow(vercelGatewayModelsSource.url, gatewayModels(), hoursAgo(1));
    const heldProviderModelsUrl = openRouterProviderModelsSource('Provider 0').url;
    let releaseProviderModels!: () => void;
    const providerModelsGate = new Promise<void>(resolve => {
      releaseProviderModels = resolve;
    });
    let signalProviderModelsStarted!: () => void;
    const providerModelsStarted = new Promise<void>(resolve => {
      signalProviderModelsStarted = resolve;
    });
    const fetchResponse = fetchSpy.getMockImplementation();
    if (!fetchResponse) throw new Error('fetch mock is missing');
    fetchSpy.mockImplementation(async (input, init) => {
      if (String(input) === heldProviderModelsUrl) {
        signalProviderModelsStarted();
        await providerModelsGate;
      }
      return fetchResponse(input, init);
    });

    const refresh = refreshMetadataCache();
    const outcome = refresh.then(
      () => 'resolved' as const,
      () => 'rejected' as const
    );
    const endpointUrlsWhileHeld = { openRouter: [] as string[], vercel: [] as string[] };
    try {
      const started = await Promise.race([
        providerModelsStarted.then(() => true),
        outcome.then(() => false),
      ]);
      expect(started).toBe(true);
      endpointUrlsWhileHeld.openRouter = fetchedEndpointsUrls(OPENROUTER.apiUrl);
      endpointUrlsWhileHeld.vercel = fetchedEndpointsUrls(VERCEL_AI_GATEWAY.apiUrl);
    } finally {
      releaseProviderModels();
    }
    const summary = await refresh;

    expect(endpointUrlsWhileHeld.openRouter).toContain(openRouterEndpointsUrl('vendor/model-0'));
    expect(endpointUrlsWhileHeld.vercel).toContain(vercelEndpointsUrl('vendor/model-0'));
    expect(summary).toMatchObject({ failed_count: 0, stale_count: 0 });
  });

  it('reconciles speculative endpoints with added and removed models', async () => {
    const sharedIds = gatewayModelIds().slice(0, 50);
    const removedIds = gatewayModelIds('removed').slice(0, 50);
    const addedIds = gatewayModelIds('added').slice(0, 50);
    await storeRow(
      openRouterGatewayModelsSource.url,
      gatewayModelsForIds([...sharedIds, ...removedIds]),
      hoursAgo(1)
    );
    respond(openRouterGatewayModelsSource.url, () =>
      Response.json(gatewayModelsForIds([...sharedIds, ...addedIds]))
    );

    const summary = await refreshMetadataCache();

    const removedUrls = removedIds.map(openRouterEndpointsUrl);
    const currentUrls = [...sharedIds, ...addedIds].map(openRouterEndpointsUrl);
    const urls = fetchedUrls();
    const fetchCounts = new Map<string, number>();
    for (const url of urls) fetchCounts.set(url, (fetchCounts.get(url) ?? 0) + 1);
    expect(removedUrls.every(url => fetchCounts.get(url) === 1)).toBe(true);
    expect(currentUrls.every(url => fetchCounts.get(url) === 1)).toBe(true);
    const rows = await db
      .select({ url: ai_gateway_metadata_cache.url })
      .from(ai_gateway_metadata_cache);
    const storedUrls = new Set(rows.map(row => row.url));
    expect(removedUrls.some(url => storedUrls.has(url))).toBe(false);
    expect(currentUrls.every(url => storedUrls.has(url))).toBe(true);
    expect(summary.source_count).toBe(new Set(urls).size - removedUrls.length);
    expect(summary).toMatchObject({ failed_count: 0, stale_count: 0 });
  });

  it('settles speculative endpoint fetches and leaves them uncommitted when a provider-model write fails', async () => {
    await storeRow(openRouterGatewayModelsSource.url, gatewayModels('stored'), hoursAgo(1));
    const heldUrl = openRouterEndpointsUrl('stored/model-0');
    let releaseHeldEndpoint!: () => void;
    const heldEndpointGate = new Promise<void>(resolve => {
      releaseHeldEndpoint = resolve;
    });
    let signalHeldEndpointStarted!: () => void;
    const heldEndpointStarted = new Promise<void>(resolve => {
      signalHeldEndpointStarted = resolve;
    });
    const fetchResponse = fetchSpy.getMockImplementation();
    if (!fetchResponse) throw new Error('fetch mock is missing');
    fetchSpy.mockImplementation(async (input, init) => {
      if (String(input) === heldUrl) {
        signalHeldEndpointStarted();
        await heldEndpointGate;
      }
      return fetchResponse(input, init);
    });

    const insert = db.insert.bind(db);
    let insertCalls = 0;
    let signalWriteFailed!: () => void;
    const writeFailed = new Promise<void>(resolve => {
      signalWriteFailed = resolve;
    });
    jest.spyOn(db, 'insert').mockImplementation(table => {
      insertCalls += 1;
      if (insertCalls === 2) {
        signalWriteFailed();
        throw new Error('provider write failed');
      }
      return insert(table);
    });

    const refresh = refreshMetadataCache();
    const outcome = refresh.then(
      () => 'resolved' as const,
      () => 'rejected' as const
    );
    try {
      const endpointStarted = await Promise.race([
        heldEndpointStarted.then(() => true),
        outcome.then(() => false),
      ]);
      expect(endpointStarted).toBe(true);
      await writeFailed;
      const beforeRelease = await Promise.race([
        outcome,
        new Promise<'pending'>(resolve => setImmediate(() => resolve('pending'))),
      ]);
      expect(beforeRelease).toBe('pending');
    } finally {
      releaseHeldEndpoint();
    }
    await expect(refresh).rejects.toThrow('provider write failed');

    const rows = await db
      .select({ url: ai_gateway_metadata_cache.url })
      .from(ai_gateway_metadata_cache);
    expect(rows.some(row => row.url === openRouterGatewayModelsSource.url)).toBe(true);
    expect(rows.some(row => MODEL_ENDPOINTS_URL_PATTERN.test(row.url))).toBe(false);
  });

  it('scheduled refresh skips fresh sources and refreshes due, missing, and invalid-timestamp sources', async () => {
    const now = Date.now();
    const dateNow = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const freshUpdatedAt = new Date(now - METADATA_CACHE_FRESH_FOR_MS + 1).toISOString();
      const dueUpdatedAt = new Date(now - 10 * 60_000).toISOString();
      const freshEndpointUrl = openRouterEndpointsUrl('vendor/model-0');
      const dueEndpointUrl = openRouterEndpointsUrl('vendor/model-1');
      const invalidEndpointUrl = openRouterEndpointsUrl('vendor/model-2');
      const missingEndpointUrl = openRouterEndpointsUrl('vendor/model-3');
      const freshProviderUrl = openRouterProviderModelsSource('Provider 0').url;
      const dueProviderUrl = openRouterProviderModelsSource('Provider 1').url;
      await storeRow(openRouterModelsMetadataSource.url, catalogModels(), freshUpdatedAt);
      respond(openRouterModelsMetadataSource.url, () => new Response(null, { status: 503 }));
      await storeRow(modelsDevCatalogSource.url, modelsDevCatalog(), dueUpdatedAt);
      await storeRow(openRouterProvidersSource.url, { data: providers(10) }, freshUpdatedAt);
      await storeRow(freshProviderUrl, { data: { models: [] } }, freshUpdatedAt);
      await storeRow(dueProviderUrl, { data: { models: [] } }, dueUpdatedAt);
      await storeRow(freshEndpointUrl, { data: { endpoints: [] } }, freshUpdatedAt);
      await storeRow(dueEndpointUrl, { data: { endpoints: [] } }, dueUpdatedAt);
      // Postgres accepts infinity for timestamptz, while JavaScript parses it as an invalid date.
      await storeRow(invalidEndpointUrl, { data: { endpoints: [] } }, 'infinity');

      const summary = await refreshMetadataCache({ skipFresh: true });

      const urls = fetchedUrls();
      expect(urls).not.toContain(openRouterModelsMetadataSource.url);
      expect(urls).not.toContain(openRouterProvidersSource.url);
      expect(urls).not.toContain(freshProviderUrl);
      expect(urls).not.toContain(freshEndpointUrl);
      expect(urls).toContain(modelsDevCatalogSource.url);
      expect(urls).toContain(dueProviderUrl);
      expect(urls).toContain(dueEndpointUrl);
      expect(urls).toContain(invalidEndpointUrl);
      expect(urls).toContain(missingEndpointUrl);
      expect(new Date((await readRow(freshEndpointUrl)).updated_at).toISOString()).toBe(
        freshUpdatedAt
      );
      expect(new Date((await readRow(freshProviderUrl)).updated_at).toISOString()).toBe(
        freshUpdatedAt
      );
      expect(new Date((await readRow(dueEndpointUrl)).updated_at).getTime()).toBeGreaterThan(
        Date.parse(dueUpdatedAt)
      );
      expect(new Date((await readRow(invalidEndpointUrl)).updated_at).getTime()).toBeGreaterThan(
        Date.parse(dueUpdatedAt)
      );
      expect(summary).toMatchObject({ failed_count: 0, stale_count: 0 });
      expect(summary.source_count).toBe(new Set(urls).size + 4);
      expect(staleWarnings()).toEqual([]);
    } finally {
      dateNow.mockRestore();
    }
  });

  it('treats a row verified at the freshness boundary as due', async () => {
    const now = 1_800_000_000_000;
    const dateNow = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const freshUrl = openRouterModelsMetadataSource.url;
      const dueUrl = modelsDevCatalogSource.url;
      const invalidUrl = openRouterEmbeddingModelsMetadataSource.url;
      await storeRow(
        freshUrl,
        catalogModels(),
        new Date(now - METADATA_CACHE_FRESH_FOR_MS + 1).toISOString()
      );
      await storeRow(
        dueUrl,
        modelsDevCatalog(),
        new Date(now - METADATA_CACHE_FRESH_FOR_MS).toISOString()
      );
      // Postgres accepts infinity for timestamptz, while JavaScript parses it as an invalid date.
      await storeRow(invalidUrl, { data: [] }, 'infinity');

      await refreshMetadataCache({ skipFresh: true });

      const urls = fetchedUrls();
      expect(urls).not.toContain(freshUrl);
      expect(urls).toContain(dueUrl);
      expect(urls).toContain(invalidUrl);
    } finally {
      dateNow.mockRestore();
    }
  });

  it('refreshes a row verified on the previous cron tick at the next tick', async () => {
    const now = 1_800_000_000_000;
    const dateNow = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const url = openRouterModelsMetadataSource.url;
      await storeRow(url, catalogModels(), new Date(now - 5 * 60_000 + 5_000).toISOString());

      await refreshMetadataCache({ skipFresh: true });

      expect(fetchedUrls()).toContain(url);
    } finally {
      dateNow.mockRestore();
    }
  });

  it('refreshes a row committed after a budget-limited run at the next tick', async () => {
    const now = 1_800_000_000_000;
    const dateNow = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const url = openRouterModelsMetadataSource.url;
      // The previous run spent its full fetch budget, then committed this row 5s later.
      const committedAt = now - 5 * 60_000 + REFRESH_BUDGET_MS + 5_000;
      await storeRow(url, catalogModels(), new Date(committedAt).toISOString());

      await refreshMetadataCache({ skipFresh: true });

      expect(fetchedUrls()).toContain(url);
    } finally {
      dateNow.mockRestore();
    }
  });

  it('refreshes a row committed at the end of the cron route max duration at the next tick', async () => {
    const now = 1_800_000_000_000;
    const dateNow = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const url = openRouterModelsMetadataSource.url;
      await storeRow(url, catalogModels(), new Date(now - 60_000).toISOString());

      await refreshMetadataCache({ skipFresh: true });

      expect(fetchedUrls()).toContain(url);
    } finally {
      dateNow.mockRestore();
    }
  });

  it('scheduled warm refresh performs no fetch or database work when every row is fresh', async () => {
    await refreshMetadataCache();
    fetchSpy.mockClear();
    const insertSpy = jest.spyOn(db, 'insert');
    const updateSpy = jest.spyOn(db, 'update');

    const summary = await refreshMetadataCache({ skipFresh: true });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(insertSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ failed_count: 0, stale_count: 0 });
    expect(summary.source_count).toBeGreaterThan(0);
  });

  it('manual refresh still fetches every source even when its row was just verified', async () => {
    await storeRow(openRouterModelsMetadataSource.url, catalogModels(), new Date().toISOString());

    const summary = await refreshMetadataCache();

    expect(fetchedUrls()).toContain(openRouterModelsMetadataSource.url);
    expect(summary.failed_count).toBe(0);
  });

  it('uses a conditional 304 request to advance updated_at without rewriting data', async () => {
    const url = openRouterModelsMetadataSource.url;
    const oldData = catalogModels();
    const oldUpdatedAt = hoursAgo(1);
    await storeRow(url, oldData, oldUpdatedAt);
    const row = await readRow(url);
    seedValidators({ [url]: { version: row.updated_at, etag: '"v1"' } });
    respond(url, () => new Response(null, { status: 304, headers: { etag: '"v1"' } }));
    const updateSpy = jest.spyOn(db, 'update');

    const summary = await refreshMetadataCache({ skipFresh: true });

    expect(fetchHeadersFor(url).get('if-none-match')).toBe('"v1"');
    expect(fetchCallsFor(url)).toHaveLength(1);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy.mock.calls[0][0]).toBe(ai_gateway_metadata_cache);
    const stored = await readRow(url);
    expect(stored.data).toEqual(oldData);
    expect(new Date(stored.updated_at).getTime()).toBeGreaterThan(Date.parse(oldUpdatedAt));
    expect(stored.updated_at).not.toBe(row.updated_at);
    expect(storedValidators()[url]).toEqual({ version: stored.updated_at, etag: '"v1"' });
    expect(mockRedis.set).toHaveBeenCalledWith(
      METADATA_CACHE_VALIDATORS_REDIS_KEY,
      expect.any(String),
      { ex: 24 * 60 * 60 }
    );
    expect(summary).toMatchObject({ failed_count: 0, stale_count: 0 });
  });

  it('sends stored validators and writes the new body and validator after a changed 200 response', async () => {
    const url = modelsDevCatalogSource.url;
    const oldData = modelsDevCatalog();
    const oldUpdatedAt = hoursAgo(1);
    await storeRow(url, oldData, oldUpdatedAt);
    const row = await readRow(url);
    seedValidators({ [url]: { version: row.updated_at, etag: '"v1"' } });
    const changed = { ...oldData, changed: { models: {} } };
    respond(url, () => Response.json(changed, { headers: { etag: '"v2"' } }));
    const updateSpy = jest.spyOn(db, 'update');

    const summary = await refreshMetadataCache({ skipFresh: true });

    expect(fetchHeadersFor(url).get('if-none-match')).toBe('"v1"');
    const stored = await readRow(url);
    expect(stored.data).toEqual(changed);
    expect(stored.updated_at).not.toBe(row.updated_at);
    expect(updateSpy).not.toHaveBeenCalled();
    expect(storedValidators()[url]).toEqual({ version: stored.updated_at, etag: '"v2"' });
    expect(summary).toMatchObject({ failed_count: 0, stale_count: 0 });
  });

  it('invalidates a stored validator when a 200 response has no validators', async () => {
    const url = modelsDevCatalogSource.url;
    await storeRow(url, modelsDevCatalog(), hoursAgo(1));
    const row = await readRow(url);
    seedValidators({ [url]: { version: row.updated_at, etag: '"v1"' } });
    respond(url, () => Response.json({ ...modelsDevCatalog(), changed: { models: {} } }));

    await refreshMetadataCache({ skipFresh: true });

    expect(storedValidators()[url]).toBeUndefined();
  });

  it('falls back to unconditional fetches when redis fails', async () => {
    const url = modelsDevCatalogSource.url;
    const oldData = modelsDevCatalog();
    await storeRow(url, oldData, hoursAgo(1));
    const row = await readRow(url);
    seedValidators({ [url]: { version: row.updated_at, etag: '"v1"' } });
    const changed = { ...oldData, changed: { models: {} } };
    respond(url, () => Response.json(changed, { headers: { etag: '"v2"' } }));
    mockRedisShouldFail = true;

    const summary = await refreshMetadataCache({ skipFresh: true });

    expect(fetchHeadersFor(url).get('if-none-match')).toBeNull();
    expect((await readRow(url)).data).toEqual(changed);
    expect(summary.failed_count).toBe(0);
  });

  it('ignores an oversized validator snapshot and fetches unconditionally', async () => {
    const url = modelsDevCatalogSource.url;
    await storeRow(url, modelsDevCatalog(), hoursAgo(1));
    const row = await readRow(url);
    const oversized = JSON.stringify({
      [url]: { version: row.updated_at, etag: '"v1"' },
      padding: 'x'.repeat(600 * 1024),
    });
    expect(oversized.length).toBeGreaterThan(512 * 1024);
    mockRedisStore.set(METADATA_CACHE_VALIDATORS_REDIS_KEY, oversized);

    await refreshMetadataCache({ skipFresh: true });

    expect(fetchHeadersFor(url).get('if-none-match')).toBeNull();
  });

  it('invalidates a validator and retries unconditionally when a 304 row does not parse', async () => {
    const url = modelsDevCatalogSource.url;
    await storeRow(url, {}, hoursAgo(1));
    const row = await readRow(url);
    seedValidators({ [url]: { version: row.updated_at, etag: '"v1"' } });
    let calls = 0;
    respond(url, () => {
      calls += 1;
      return calls === 1
        ? new Response(null, { status: 304, headers: { etag: '"v1"' } })
        : Response.json(modelsDevCatalog(), { headers: { etag: '"v2"' } });
    });

    const summary = await refreshMetadataCache({ skipFresh: true });

    const callsForUrl = fetchCallsFor(url);
    expect(callsForUrl).toHaveLength(2);
    expect(new Headers(callsForUrl[0][1]?.headers).get('if-none-match')).toBe('"v1"');
    expect(new Headers(callsForUrl[1][1]?.headers).get('if-none-match')).toBeNull();
    const stored = await readRow(url);
    expect(stored.data).toEqual(modelsDevCatalog());
    expect(storedValidators()[url]).toEqual({ version: stored.updated_at, etag: '"v2"' });
    expect(summary).toMatchObject({ failed_count: 0, stale_count: 0 });
  });

  it('treats a row updated between the 304 re-read and compare-and-swap as fresh without retrying', async () => {
    const url = modelsDevCatalogSource.url;
    await storeRow(url, modelsDevCatalog(), hoursAgo(1));
    const row = await readRow(url);
    seedValidators({ [url]: { version: row.updated_at, etag: '"v1"' } });
    respond(url, () => new Response(null, { status: 304, headers: { etag: '"v1"' } }));
    const concurrentData = { ...modelsDevCatalog(), concurrent: { models: {} } };
    const concurrentUpdatedAt = new Date(Date.parse(row.updated_at) + 60_000).toISOString();
    let raceInjected = false;
    const { originalUpdate } = interceptUpdateBeforeExecution(async () => {
      if (raceInjected) return;
      raceInjected = true;
      await originalUpdate(ai_gateway_metadata_cache)
        .set({ data: concurrentData, updated_at: concurrentUpdatedAt })
        .where(eq(ai_gateway_metadata_cache.url, url));
    });

    const summary = await refreshMetadataCache({ skipFresh: true });

    expect(raceInjected).toBe(true);
    expect(fetchCallsFor(url)).toHaveLength(1);
    const stored = await readRow(url);
    expect(stored.data).toEqual(concurrentData);
    expect(new Date(stored.updated_at).toISOString()).toBe(concurrentUpdatedAt);
    expect(storedValidators()[url]).toBeUndefined();
    expect(summary).toMatchObject({ failed_count: 0, stale_count: 0 });
  });

  it('retries unconditionally when a 304 row was deleted while the fetch was in flight', async () => {
    const url = modelsDevCatalogSource.url;
    await storeRow(url, modelsDevCatalog(), hoursAgo(1));
    const row = await readRow(url);
    seedValidators({ [url]: { version: row.updated_at, etag: '"v1"' } });
    const baseFetch = fetchSpy.getMockImplementation();
    if (!baseFetch) throw new Error('fetch mock is missing');
    let calls = 0;
    fetchSpy.mockImplementation(async (input, init) => {
      if (String(input) === url) {
        calls += 1;
        if (calls === 1) {
          await db.delete(ai_gateway_metadata_cache).where(eq(ai_gateway_metadata_cache.url, url));
          return new Response(null, { status: 304, headers: { etag: '"v1"' } });
        }
        return Response.json(modelsDevCatalog(), { headers: { etag: '"v2"' } });
      }
      return baseFetch(input, init);
    });

    const summary = await refreshMetadataCache({ skipFresh: true });

    const callsForUrl = fetchCallsFor(url);
    expect(callsForUrl).toHaveLength(2);
    expect(new Headers(callsForUrl[0][1]?.headers).get('if-none-match')).toBe('"v1"');
    expect(new Headers(callsForUrl[1][1]?.headers).get('if-none-match')).toBeNull();
    const stored = await readRow(url);
    expect(stored.data).toEqual(modelsDevCatalog());
    expect(storedValidators()[url]).toEqual({ version: stored.updated_at, etag: '"v2"' });
    expect(summary).toMatchObject({ failed_count: 0, stale_count: 0 });
  });

  it('reports a failed retry after a 304 against an invalid row as stale', async () => {
    const url = modelsDevCatalogSource.url;
    const staleUpdatedAt = new Date(Date.now() - 2 * DAY_MS).toISOString();
    await storeRow(url, {}, staleUpdatedAt);
    const row = await readRow(url);
    seedValidators({ [url]: { version: row.updated_at, etag: '"v1"' } });
    let calls = 0;
    respond(url, () => {
      calls += 1;
      return calls === 1
        ? new Response(null, { status: 304, headers: { etag: '"v1"' } })
        : new Response(null, { status: 503, statusText: 'Unavailable' });
    });

    const summary = await refreshMetadataCache({ skipFresh: true });

    expect(fetchCallsFor(url)).toHaveLength(2);
    expect((await readRow(url)).data).toEqual({});
    expect(summary).toMatchObject({ failed_count: 1, stale_count: 1 });
    const [warning, ...otherWarnings] = staleWarnings();
    expect(otherWarnings).toEqual([]);
    expect(warning).toContain(url);
  });

  it('does not update removed speculative endpoint rows when their conditional fetch returns 304', async () => {
    const removedUrl = openRouterEndpointsUrl('vendor/model-removed');
    await storeRow(
      openRouterGatewayModelsSource.url,
      gatewayModelsForIds([...gatewayModelIds().slice(0, 99), 'vendor/model-removed']),
      hoursAgo(1)
    );
    await storeRow(removedUrl, { data: { endpoints: [] } }, hoursAgo(1));
    const removedRow = await readRow(removedUrl);
    seedValidators({
      [removedUrl]: { version: removedRow.updated_at, etag: '"removed"' },
    });
    respond(removedUrl, () => new Response(null, { status: 304, headers: { etag: '"removed"' } }));
    const updateSpy = jest.spyOn(db, 'update');

    const summary = await refreshMetadataCache({ skipFresh: true });

    expect(fetchHeadersFor(removedUrl).get('if-none-match')).toBe('"removed"');
    expect(updateSpy).not.toHaveBeenCalled();
    expect((await readRow(removedUrl)).updated_at).toBe(removedRow.updated_at);
    expect(storedValidators()[removedUrl]).toBeUndefined();
    expect(summary).toMatchObject({ failed_count: 0, stale_count: 0 });
  });
});

describe('findStaleMetadataCacheSources', () => {
  const providerModelsUrl = (name: string) => openRouterProviderModelsSource(name).url;
  let now: Date;

  async function setAge(url: string, ageMs: number) {
    await db
      .update(ai_gateway_metadata_cache)
      .set({ updated_at: new Date(now.getTime() - ageMs).toISOString() })
      .where(eq(ai_gateway_metadata_cache.url, url));
  }

  beforeEach(async () => {
    await refreshMetadataCache();
    now = new Date();
  });

  it('reports nothing when every source was just refreshed', async () => {
    await expect(findStaleMetadataCacheSources(now, 50)).resolves.toEqual({
      count: 0,
      oldestUpdatedAt: null,
      sources: [],
    });
  });

  it('reports stale sources, oldest first, while the newest row is fresh', async () => {
    const oldestUrl = providerModelsUrl('Provider 1');
    const middleUrl = openRouterEndpointsUrl('vendor/model-1');
    const newestStaleUrl = modelsDevCatalogSource.url;
    await setAge(newestStaleUrl, 2 * DAY_MS);
    await setAge(oldestUrl, 5 * DAY_MS);
    await setAge(middleUrl, 3 * DAY_MS);
    await setAge(providerModelsUrl('Provider 0'), HOUR_MS);

    const result = await findStaleMetadataCacheSources(now, 50);

    expect(result.count).toBe(3);
    expect(result.oldestUpdatedAt).toEqual(new Date(now.getTime() - 5 * DAY_MS));
    expect(result.sources).toEqual([
      { url: oldestUrl, updatedAt: new Date(now.getTime() - 5 * DAY_MS) },
      { url: middleUrl, updatedAt: new Date(now.getTime() - 3 * DAY_MS) },
      { url: newestStaleUrl, updatedAt: new Date(now.getTime() - 2 * DAY_MS) },
    ]);
  });

  it('treats a row exactly as old as the refresh job threshold as stale', async () => {
    await setAge(modelsDevCatalogSource.url, METADATA_CACHE_STALE_AFTER_MS);
    await setAge(openRouterEmbeddingModelsMetadataSource.url, METADATA_CACHE_STALE_AFTER_MS - 1);

    const result = await findStaleMetadataCacheSources(now, 50);

    expect(result.sources.map(source => source.url)).toEqual([modelsDevCatalogSource.url]);
  });

  it('ignores stale rows of sources that the refresh no longer fetches', async () => {
    const staleAt = new Date(now.getTime() - 9 * DAY_MS).toISOString();
    await storeRow(openRouterEndpointsUrl('vendor/removed-model'), {}, staleAt);
    await storeRow(providerModelsUrl('Removed Provider'), {}, staleAt);

    await expect(findStaleMetadataCacheSources(now, 50)).resolves.toMatchObject({
      count: 0,
      sources: [],
    });
  });

  it('lists a catalog or provider-models source that was never stored, but not an endpoints source', async () => {
    const missingProviderUrl = providerModelsUrl('Provider 2');
    await db
      .delete(ai_gateway_metadata_cache)
      .where(
        inArray(ai_gateway_metadata_cache.url, [
          missingProviderUrl,
          modelsDevCatalogSource.url,
          openRouterEndpointsUrl('vendor/model-3'),
        ])
      );
    await setAge(providerModelsUrl('Provider 4'), 2 * DAY_MS);

    const result = await findStaleMetadataCacheSources(now, 50);

    expect(result.count).toBe(3);
    expect(result.oldestUpdatedAt).toEqual(new Date(now.getTime() - 2 * DAY_MS));
    expect(result.sources.map(source => source.url).toSorted()).toEqual(
      [modelsDevCatalogSource.url, missingProviderUrl, providerModelsUrl('Provider 4')].toSorted()
    );
    expect(result.sources.slice(0, 2).every(source => source.updatedAt === null)).toBe(true);
    expect(result.sources[2]).toEqual({
      url: providerModelsUrl('Provider 4'),
      updatedAt: new Date(now.getTime() - 2 * DAY_MS),
    });
  });

  it('counts every stale source but lists at most the limit, oldest first', async () => {
    const modelIds = gatewayModelIds().slice(0, 5);
    for (const [index, modelId] of modelIds.entries()) {
      await setAge(openRouterEndpointsUrl(modelId), (index + 2) * DAY_MS);
    }

    const result = await findStaleMetadataCacheSources(now, 3);

    expect(result.count).toBe(5);
    expect(result.oldestUpdatedAt).toEqual(new Date(now.getTime() - 6 * DAY_MS));
    expect(result.sources.map(source => source.url)).toEqual(
      [4, 3, 2].map(index => openRouterEndpointsUrl(modelIds[index]))
    );
  });
});
