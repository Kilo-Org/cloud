import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { eq, inArray } from 'drizzle-orm';
import { ai_gateway_metadata_cache } from '@kilocode/db/schema';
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
import { openRouterProvidersSource } from '@/lib/providers/openrouter/sync-providers';
import { vercelProviderLogosSource } from './vercel-provider-logos';
import { VERCEL_LOGO_BASE } from '@/lib/providers/vercel-logo-url';
import { openRouterZdrSource } from '@/lib/providers/openrouter/endpoint-retention';
import { openRouterProviderModelsSource } from '@/lib/providers/openrouter/fetch-provider-models';
import {
  modelsDevCatalogSource,
  modelsDevPricingSource,
} from '@/lib/providers/direct-byok/models-dev';
import {
  findStaleMetadataCacheSources,
  METADATA_CACHE_STALE_AFTER_MS,
  refreshMetadataCache,
} from './refresh-metadata-cache';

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

function gatewayModels(prefix = 'vendor') {
  return {
    data: gatewayModelIds(prefix).map((id, index) => ({ id, name: `Model ${index}` })),
  };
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

function logoCatalog() {
  return Object.fromEntries(
    Array.from({ length: 60 }, (_, i) => [
      `provider-${i}`,
      `${VERCEL_LOGO_BASE}brand-${i}.png?v=123`,
    ])
  );
}

function logoPage(logoUrls: Record<string, unknown>) {
  const record = `6a:${JSON.stringify(['$', 'component', null, { children: ['$', { logoUrls }] }])}\n`;
  const split = record.indexOf('brand-0') + 3;
  return new Response(
    [record.slice(0, split), record.slice(split)]
      .map(chunk => `<script>self.__next_f.push(${JSON.stringify([1, chunk])})</script>`)
      .join('')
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

function fetchedUrls() {
  return fetchSpy.mock.calls.map(([input]) => String(input));
}

function fetchedEndpointsUrls(gatewayApiUrl: string) {
  return fetchedUrls().filter(
    url => url.startsWith(`${gatewayApiUrl}/models/`) && MODEL_ENDPOINTS_URL_PATTERN.test(url)
  );
}

beforeEach(async () => {
  await db.delete(ai_gateway_metadata_cache).where(sql`true`);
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
    [vercelProviderLogosSource.url, () => logoPage(logoCatalog())],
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
  it('caches only trusted logo URLs from the split Vercel page and keeps them on a failed refresh', async () => {
    const { url, parse } = vercelProviderLogosSource;
    const logos = logoCatalog();
    respond(url, () =>
      logoPage({
        ...logos,
        'display name': logos['provider-0'],
        external: 'https://untrusted.invalid/logo.png',
        outside: `${VERCEL_LOGO_BASE}../other.png`,
        malformed: { url: 'invalid' },
      })
    );
    await refreshMetadataCache();
    const stored = await readRow(url);
    expect(stored.data).toEqual(logos);
    expect(parse(stored.data).get('provider-0')).toBe(logos['provider-0']);

    for (const broken of [
      () => new Response('<html>changed layout</html>'),
      () => logoPage({ only: logos['provider-0'] }),
    ]) {
      respond(url, broken);
      await expect(refreshMetadataCache()).resolves.toMatchObject({
        failed_count: 1,
        stale_count: 0,
      });
      expect(await readRow(url)).toEqual(stored);
    }
  });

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
