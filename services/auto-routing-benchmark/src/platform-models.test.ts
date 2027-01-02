import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BENCHMARK_CATALOG_BODY_TIMEOUT_MS,
  BenchmarkModelCatalogSchema,
  benchmarkPairUnavailability,
  CATALOG_CONTEXT_TOO_SMALL_REASON,
  CATALOG_NO_TEXT_OUTPUT_REASON,
  CATALOG_NO_TOOL_SUPPORT_REASON,
  CATALOG_PAIR_UNAVAILABLE_REASON,
  MIN_BENCHMARK_INPUT_TOKENS,
  catalogCandidatePrices,
  catalogModelVariants,
  catalogUsageCostUsd,
  createBenchmarkModelCatalogIndex,
  fetchBenchmarkModelCatalog,
  catalogSupportsBenchmarkPair,
  invalidateBenchmarkModelCatalogCache,
  platformRegistryEntries,
} from './platform-models';

beforeEach(() => {
  invalidateBenchmarkModelCatalogCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('catalog candidate pricing', () => {
  it('keeps normal models usable alongside variable-price virtual models', () => {
    const catalog = BenchmarkModelCatalogSchema.parse({
      data: [
        { id: 'synthetic/virtual', pricing: { prompt: '-1', completion: '-1' } },
        {
          id: 'synthetic/normal',
          pricing: { prompt: '0.002', completion: '0.003', input_cache_read: '-1' },
        },
        { id: 'synthetic/malformed', pricing: 'unavailable' },
      ],
    });
    const prices = catalogCandidatePrices(catalog);
    expect(prices.get('synthetic/virtual')).toBeNull();
    expect(prices.get('synthetic/normal')).toEqual({
      promptUsdPerToken: 0.002,
      completionUsdPerToken: 0.003,
      cacheReadUsdPerToken: null,
    });
    expect(prices.get('synthetic/malformed')).toBeNull();
  });

  it('keeps USD-per-token catalog prices and treats missing or invalid prices as unpriced', () => {
    const prices = catalogCandidatePrices(
      BenchmarkModelCatalogSchema.parse({
        data: [
          {
            id: 'synthetic/priced',
            pricing: { prompt: '0.002', completion: '0.003', input_cache_read: '0.0001' },
          },
          { id: 'synthetic/uncached', pricing: { prompt: '0.002', completion: '0.003' } },
          { id: 'synthetic/missing' },
          { id: 'synthetic/invalid', pricing: { prompt: 'invalid', completion: '0.003' } },
        ],
      })
    );
    expect(prices.get('synthetic/priced')).toEqual({
      promptUsdPerToken: 0.002,
      completionUsdPerToken: 0.003,
      cacheReadUsdPerToken: 0.0001,
    });
    expect(prices.get('synthetic/uncached')?.cacheReadUsdPerToken).toBeNull();
    expect(prices.get('synthetic/missing')).toBeNull();
    expect(prices.get('synthetic/invalid')).toBeNull();
  });
});

const catalog = BenchmarkModelCatalogSchema.parse({
  data: [
    {
      id: 'manual/reasoning',
      opencode: {
        variants: {
          instant: { reasoning: { enabled: false, effort: 'none' } },
          thinking: { reasoning: { enabled: true, effort: 'high' } },
          max: { reasoning: { effort: 'max' } },
          curated: { verbosity: 'high' },
          empty: { reasoning: {} },
        },
      },
    },
    {
      id: 'auto/reasoning',
      opencode: {
        variants: {
          low: { reasoning: { effort: 'low' } },
          xhigh: { reasoning: { effort: 'xhigh' } },
        },
      },
    },
    { id: 'plain/model' },
    { id: 'preset/model', opencode: { variants: { curated: { verbosity: 'high' } } } },
  ],
});

describe('catalog usage cost', () => {
  const model = BenchmarkModelCatalogSchema.parse({
    data: [{ id: 'vendor/priced', pricing: { prompt: '0.001', completion: '0.002' } }],
  }).data.at(0);
  if (!model) throw new Error('priced model missing');
  const usage = { inputTokens: 10, cachedInputTokens: null, outputTokens: 5 };

  it('prices whole non-negative counts', () => {
    expect(catalogUsageCostUsd(model, usage)).toBeCloseTo(0.02);
  });

  it('uses the cache-read rate when present and falls back to the prompt rate otherwise', () => {
    const cachedUsage = { inputTokens: 1000, cachedInputTokens: 800, outputTokens: 0 };
    const cachedModel = BenchmarkModelCatalogSchema.parse({
      data: [
        {
          id: 'synthetic/cached',
          pricing: { prompt: '0.001', completion: '0.002', input_cache_read: '0.0001' },
        },
      ],
    }).data.at(0);
    if (!cachedModel) throw new Error('cached model missing');
    expect(catalogUsageCostUsd(cachedModel, cachedUsage)).toBeCloseTo(0.28);
    expect(catalogUsageCostUsd(model, cachedUsage)).toBeCloseTo(1);
  });

  it.each([
    { inputTokens: -10 },
    { outputTokens: -5 },
    { cachedInputTokens: -1 },
    { outputTokens: 1.5 },
    { outputTokens: Number.POSITIVE_INFINITY },
    { inputTokens: Number.MAX_VALUE },
  ])('reports no cost for impossible usage %j', invalid => {
    expect(catalogUsageCostUsd(model, { ...usage, ...invalid })).toBeNull();
  });
});

describe('platform catalog expansion', () => {
  it.each([
    ['an alias and its concrete target', ['~vendor/latest', 'vendor/current']],
    ['two aliases sharing a target', ['~vendor/latest', '~vendor/fast-latest']],
  ])('deduplicates %s using the concrete target reasoning variants', (_label, ids) => {
    const resolvedCatalog = BenchmarkModelCatalogSchema.parse({
      data: [
        {
          id: '~vendor/latest',
          alias_target: 'vendor/current',
          opencode: { variants: { stale: { reasoning: { effort: 'low' } } } },
        },
        { id: '~vendor/fast-latest', alias_target: 'vendor/current' },
        {
          id: 'vendor/current',
          opencode: { variants: { thinking: { reasoning: { effort: 'high' } } } },
        },
      ],
    });
    expect(
      platformRegistryEntries({ deciderModels: ids.map(id => ({ id })) }, resolvedCatalog)
    ).toEqual([{ model: 'vendor/current', variant: 'thinking' }]);
  });

  it('uses the served variants the pinned v1 CLI resolves and never derives its own', () => {
    const catalog = BenchmarkModelCatalogSchema.parse({
      data: [
        {
          id: 'vendor/options',
          opencode: {
            variants: {
              low: { reasoning: { effort: 'low' } },
              high: { reasoning: { effort: 'high' } },
            },
            reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
          },
        },
        {
          id: 'vendor/options-only',
          opencode: {
            reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
          },
        },
      ],
    });
    expect(platformRegistryEntries({ deciderModels: [{ id: 'vendor/options' }] }, catalog)).toEqual(
      [
        { model: 'vendor/options', variant: 'low' },
        { model: 'vendor/options', variant: 'high' },
      ]
    );
    expect(
      catalogSupportsBenchmarkPair(catalog, { model: 'vendor/options', variant: 'high' })
    ).toBe(true);
    expect(catalogSupportsBenchmarkPair(catalog, { model: 'vendor/options', variant: null })).toBe(
      false
    );
    // The CLI has no variant to resolve from reasoning_options, so the pair is the default one.
    expect(
      platformRegistryEntries({ deciderModels: [{ id: 'vendor/options-only' }] }, catalog)
    ).toEqual([{ model: 'vendor/options-only', variant: null }]);
  });

  // The pinned Kilo CLI reads the catalog's explicit variants, so those are the executable pairs.
  it('reads explicit variants and ignores malformed options', () => {
    const catalog = BenchmarkModelCatalogSchema.parse({
      data: [
        {
          id: 'vendor/custom',
          opencode: {
            reasoning_options: [{ type: 'effort', values: ['low'] }],
            variants: { deep: { reasoning: { effort: 'high' } } },
          },
        },
        {
          id: 'vendor/malformed',
          opencode: {
            reasoning_options: 'nope',
            ai_sdk_provider: 7,
            variants: { high: { reasoning: { effort: 'high' } } },
          },
        },
      ],
    });
    expect(
      platformRegistryEntries(
        { deciderModels: [{ id: 'vendor/custom' }, { id: 'vendor/malformed' }] },
        catalog
      )
    ).toEqual([
      { model: 'vendor/custom', variant: 'deep' },
      { model: 'vendor/malformed', variant: 'high' },
    ]);
  });

  it('requests a new concrete pair when an alias is retargeted', () => {
    const config = { deciderModels: [{ id: '~vendor/latest' }] };
    const entriesForTarget = (target: string) =>
      platformRegistryEntries(
        config,
        BenchmarkModelCatalogSchema.parse({
          data: [
            { id: '~vendor/latest', alias_target: target },
            { id: 'vendor/old' },
            { id: 'vendor/new' },
          ],
        })
      );
    expect(entriesForTarget('vendor/old')).toEqual([{ model: 'vendor/old', variant: null }]);
    expect(entriesForTarget('vendor/new')).toEqual([{ model: 'vendor/new', variant: null }]);
  });

  it('drops malformed alias targets without rejecting or resolving the alias to them', () => {
    const parsed = BenchmarkModelCatalogSchema.parse({
      data: [
        { id: '~vendor/object', alias_target: { name: 'Current', slug: 'vendor/current' } },
        { id: '~vendor/null', alias_target: null },
        { id: '~vendor/number', alias_target: 42 },
        { id: '~vendor/blank', alias_target: '   ' },
        { id: '~vendor/valid', alias_target: 'vendor/current' },
        { id: 'vendor/current' },
      ],
    });
    expect(parsed.data.map(model => model.alias_target)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      'vendor/current',
      undefined,
    ]);
    expect(platformRegistryEntries({ deciderModels: [{ id: '~vendor/object' }] }, parsed)).toEqual(
      []
    );
    expect(platformRegistryEntries({ deciderModels: [{ id: '~vendor/valid' }] }, parsed)).toEqual([
      { model: 'vendor/current', variant: null },
    ]);
    expect(catalogModelVariants(parsed, '~vendor/valid')).toEqual({
      model: 'vendor/current',
      variants: [null],
    });
    expect(catalogModelVariants(parsed, '~vendor/object')).toBeNull();
    expect(catalogModelVariants(parsed, '~vendor/blank')).toBeNull();
  });

  it('returns null for dangling and alias-to-alias catalog entries', () => {
    const parsed = BenchmarkModelCatalogSchema.parse({
      data: [
        { id: '~vendor/dangling', alias_target: 'vendor/missing' },
        { id: '~vendor/latest', alias_target: 'vendor/current' },
        { id: '~vendor/chain', alias_target: '~vendor/latest' },
        { id: 'vendor/current' },
      ],
    });
    expect(catalogModelVariants(parsed, '~vendor/dangling')).toBeNull();
    expect(catalogModelVariants(parsed, '~vendor/chain')).toBeNull();
  });

  it('builds a reusable index with last-wins duplicate ids, aliases and variants', () => {
    let passes = 0;
    const parsed = BenchmarkModelCatalogSchema.parse({
      data: [
        {
          id: 'vendor/model',
          opencode: {
            variants: {
              low: { reasoning: { effort: 'low' } },
              high: { reasoning: { effort: 'high' } },
            },
          },
          pricing: { prompt: '0.001', completion: '0.002' },
        },
        {
          id: 'vendor/model',
          opencode: { variants: { max: { reasoning: { effort: 'max' } } } },
          pricing: { prompt: '0.003', completion: '0.004' },
        },
        { id: '~vendor/latest', alias_target: 'vendor/model' },
        { id: '~vendor/blank', alias_target: '   ' },
        { id: '~vendor/chain', alias_target: '~vendor/latest' },
        { id: 'vendor/plain' },
      ],
    });
    const catalog = {
      ...parsed,
      data: new Proxy(parsed.data, {
        get(target, property, receiver) {
          if (property === Symbol.iterator || property === 'map') passes += 1;
          return Reflect.get(target, property, receiver);
        },
      }),
    };
    const index = createBenchmarkModelCatalogIndex(catalog);
    expect(passes).toBe(1);
    expect(index.modelVariants('vendor/model')).toEqual({
      model: 'vendor/model',
      variants: ['max'],
    });
    expect(index.modelVariants('~vendor/latest')).toEqual({
      model: 'vendor/model',
      variants: ['max'],
    });
    expect(index.modelVariants('~vendor/blank')).toBeNull();
    expect(index.modelVariants('~vendor/chain')).toBeNull();
    expect(index.modelVariants('vendor/plain')).toEqual({
      model: 'vendor/plain',
      variants: [null],
    });
    expect(index.candidatePrices().get('vendor/model')).toEqual({
      promptUsdPerToken: 0.003,
      completionUsdPerToken: 0.004,
      cacheReadUsdPerToken: null,
    });
    expect(index.candidatePrices().has('~vendor/latest')).toBe(false);
    expect(passes).toBe(1);
  });

  it('scans catalog data once across repeated resolution, pricing, and admission lookups', () => {
    let scans = 0;
    const parsed = BenchmarkModelCatalogSchema.parse({
      data: [
        { id: '~vendor/latest', alias_target: 'vendor/current' },
        {
          id: 'vendor/current',
          opencode: { variants: { high: { reasoning: { effort: 'high' } } } },
          pricing: { prompt: '0.001', completion: '0.002' },
        },
        { id: 'vendor/plain' },
      ],
    });
    const catalog = {
      ...parsed,
      data: new Proxy(parsed.data, {
        get(target, property, receiver) {
          if (property === Symbol.iterator || property === 'map' || property === 'forEach') {
            scans += 1;
          }
          return Reflect.get(target, property, receiver);
        },
      }),
    };
    const config = { deciderModels: [{ id: '~vendor/latest' }, { id: 'vendor/current' }] };
    expect(platformRegistryEntries(config, catalog)).toEqual([
      { model: 'vendor/current', variant: 'high' },
    ]);
    expect(catalogModelVariants(catalog, '~vendor/latest')).toEqual({
      model: 'vendor/current',
      variants: ['high'],
    });
    expect(catalogModelVariants(catalog, '~vendor/latest')).toEqual({
      model: 'vendor/current',
      variants: ['high'],
    });
    expect(
      catalogSupportsBenchmarkPair(catalog, { model: 'vendor/current', variant: 'high' })
    ).toBe(true);
    expect(
      benchmarkPairUnavailability(catalog, { model: 'vendor/current', variant: 'high' })
    ).toBeNull();
    const prices = catalogCandidatePrices(catalog);
    expect(prices.get('~vendor/latest')).toBeNull();
    expect(prices.get('vendor/current')).toEqual({
      promptUsdPerToken: 0.001,
      completionUsdPerToken: 0.002,
      cacheReadUsdPerToken: null,
    });
    const index = createBenchmarkModelCatalogIndex(catalog);
    expect(index.candidatePrices().has('~vendor/latest')).toBe(false);
    expect(index.modelVariants('~vendor/latest')).toEqual({
      model: 'vendor/current',
      variants: ['high'],
    });
    expect(scans).toBe(1);

    invalidateBenchmarkModelCatalogCache();
    expect(catalogModelVariants(catalog, 'vendor/plain')).toEqual({
      model: 'vendor/plain',
      variants: [null],
    });
    expect(scans).toBe(2);
  });

  it('expands manual and auto models into all and only explicit reasoning configurations', () => {
    expect(
      platformRegistryEntries(
        {
          deciderModels: [
            { id: 'manual/reasoning' },
            { id: 'auto/reasoning' },
            { id: 'manual/reasoning' },
          ],
        },
        catalog
      )
    ).toEqual([
      { model: 'manual/reasoning', variant: 'instant' },
      { model: 'manual/reasoning', variant: 'thinking' },
      { model: 'manual/reasoning', variant: 'max' },
      { model: 'auto/reasoning', variant: 'low' },
      { model: 'auto/reasoning', variant: 'xhigh' },
    ]);
  });

  it('uses one null pair for models with no reasoning controls, not unrelated presets', () => {
    expect(
      platformRegistryEntries(
        { deciderModels: [{ id: 'plain/model' }, { id: 'preset/model' }] },
        catalog
      )
    ).toEqual([
      { model: 'plain/model', variant: null },
      { model: 'preset/model', variant: null },
    ]);
  });

  it('keeps available entries runnable when another selected model is missing', () => {
    expect(
      platformRegistryEntries(
        { deciderModels: [{ id: 'missing/model' }, { id: 'plain/model' }] },
        catalog
      )
    ).toEqual([{ model: 'plain/model', variant: null }]);
  });

  it('requires tool support and current concrete variants for exact admission', () => {
    const executable = BenchmarkModelCatalogSchema.parse({
      data: [
        { id: 'tools/model', supported_parameters: ['tools'] },
        { id: 'text/model', supported_parameters: ['temperature'] },
        { id: 'no-parameters/model', supported_parameters: [] },
        { id: '~vendor/latest', alias_target: 'tools/model' },
        {
          id: 'reasoning/model',
          opencode: { variants: { high: { reasoning: { effort: 'high' } } } },
        },
      ],
    });
    expect(catalogSupportsBenchmarkPair(executable, { model: 'tools/model', variant: null })).toBe(
      true
    );
    expect(
      catalogSupportsBenchmarkPair(executable, { model: 'no-parameters/model', variant: null })
    ).toBe(false);
    expect(catalogSupportsBenchmarkPair(executable, { model: 'text/model', variant: null })).toBe(
      false
    );
    expect(
      catalogSupportsBenchmarkPair(executable, { model: '~vendor/latest', variant: null })
    ).toBe(false);
    expect(
      catalogSupportsBenchmarkPair(executable, { model: 'tools/model', variant: 'high' })
    ).toBe(false);
    expect(
      catalogSupportsBenchmarkPair(executable, { model: 'reasoning/model', variant: 'high' })
    ).toBe(true);
    expect(
      catalogSupportsBenchmarkPair(executable, { model: 'reasoning/model', variant: 'low' })
    ).toBe(false);
    expect(
      catalogSupportsBenchmarkPair(executable, { model: 'reasoning/model', variant: null })
    ).toBe(false);
    expect(
      platformRegistryEntries(
        { deciderModels: [{ id: 'text/model' }, { id: 'tools/model' }] },
        executable
      )
    ).toEqual([{ model: 'tools/model', variant: null }]);
  });

  it('centralizes catalog tool and text-output eligibility with legacy defaults', () => {
    const executable = BenchmarkModelCatalogSchema.parse({
      data: [
        { id: 'legacy/model' },
        { id: 'missing-tools/model', supported_parameters: ['temperature'] },
        { id: 'empty-tools/model', supported_parameters: [] },
        { id: 'text/image-model', architecture: { output_modalities: ['text'] } },
        {
          id: 'text/image-and-image-model',
          architecture: { output_modalities: ['text', 'image'] },
        },
        { id: 'image/model', architecture: { output_modalities: ['image'] } },
        { id: 'audio/model', architecture: { output_modalities: ['audio'] } },
        { id: 'empty-output/model', architecture: { output_modalities: [] } },
      ],
    });
    for (const id of ['legacy/model', 'text/image-model', 'text/image-and-image-model']) {
      expect(catalogSupportsBenchmarkPair(executable, { model: id, variant: null })).toBe(true);
    }
    for (const id of [
      'missing-tools/model',
      'empty-tools/model',
      'image/model',
      'audio/model',
      'empty-output/model',
    ]) {
      expect(catalogSupportsBenchmarkPair(executable, { model: id, variant: null })).toBe(false);
    }
    expect(
      benchmarkPairUnavailability(executable, { model: 'image/model', variant: null })
    ).toEqual({ failureClass: 'catalog_absent', reason: CATALOG_NO_TEXT_OUTPUT_REASON });
    expect(
      benchmarkPairUnavailability(executable, { model: 'audio/model', variant: null })
    ).toEqual({ failureClass: 'catalog_absent', reason: CATALOG_NO_TEXT_OUTPUT_REASON });
    expect(
      benchmarkPairUnavailability(executable, { model: 'empty-tools/model', variant: null })
    ).toEqual({ failureClass: 'catalog_absent', reason: CATALOG_NO_TOOL_SUPPORT_REASON });
    expect(
      platformRegistryEntries(
        {
          deciderModels: [
            { id: 'legacy/model' },
            { id: 'text/image-and-image-model' },
            { id: 'image/model' },
            { id: 'audio/model' },
          ],
        },
        executable
      )
    ).toEqual([
      { model: 'legacy/model', variant: null },
      { model: 'text/image-and-image-model', variant: null },
    ]);
  });

  it('rejects a window whose input room after the CLI completion reservation is too small', () => {
    const executable = BenchmarkModelCatalogSchema.parse({
      data: [
        {
          id: 'reka-like/model',
          context_length: 16_384,
          top_provider: { max_completion_tokens: 14_745 },
          opencode: { variants: { high: { reasoning: { effort: 'high' } } } },
        },
        {
          id: 'reserved/model',
          context_length: 32_768,
          top_provider: { max_completion_tokens: 29_000 },
        },
        {
          id: 'capped/model',
          context_length: 32_000 + MIN_BENCHMARK_INPUT_TOKENS,
          max_completion_tokens: 1_000_000,
        },
        { id: 'default-reserve/model', context_length: 25_000 },
        {
          id: 'roomy/model',
          context_length: 32_768,
          top_provider: { max_completion_tokens: 8_192 },
        },
        { id: 'unknown/model', context_length: null },
        { id: 'malformed/model', context_length: 'wide' },
      ],
    });
    const reason = (model: string, variant: string | null = null) =>
      benchmarkPairUnavailability(executable, { model, variant });
    expect(reason('reka-like/model', 'high')).toEqual({
      failureClass: 'context_too_small',
      reason: CATALOG_CONTEXT_TOO_SMALL_REASON,
    });
    expect(reason('reserved/model')).toEqual({
      failureClass: 'context_too_small',
      reason: CATALOG_CONTEXT_TOO_SMALL_REASON,
    });
    expect(reason('capped/model')).toBeNull();
    expect(reason('default-reserve/model')).toBeNull();
    expect(reason('roomy/model')).toBeNull();
    expect(reason('unknown/model')).toBeNull();
    expect(reason('malformed/model')).toBeNull();
    expect(reason('missing/model')).toEqual({
      failureClass: 'catalog_absent',
      reason: CATALOG_PAIR_UNAVAILABLE_REASON,
    });
    expect(
      catalogSupportsBenchmarkPair(executable, { model: 'reserved/model', variant: null })
    ).toBe(true);
  });

  it('does not execute an alias whose concrete target is absent', () => {
    expect(
      platformRegistryEntries(
        { deciderModels: [{ id: '~vendor/latest' }] },
        BenchmarkModelCatalogSchema.parse({
          data: [{ id: '~vendor/latest', alias_target: 'vendor/missing' }],
        })
      )
    ).toEqual([]);
  });

  it('validates catalog reasoning control values at runtime', () => {
    expect(
      BenchmarkModelCatalogSchema.safeParse({
        data: [
          {
            id: 'm',
            opencode: {
              variants: { thinking: { reasoning: { enabled: 'true' } } },
            },
          },
        ],
      }).success
    ).toBe(false);
    expect(
      BenchmarkModelCatalogSchema.safeParse({
        data: [
          {
            id: 'm',
            opencode: {
              variants: { high: { reasoning: { effort: 'bogus' } } },
            },
          },
        ],
      }).success
    ).toBe(false);
  });

  it('fails closed on catalog HTTP errors', async () => {
    const env = { KILO_WEB_API_BASE_URL: 'https://app.test' };
    await expect(
      fetchBenchmarkModelCatalog(
        env,
        vi.fn<typeof fetch>().mockResolvedValue(new Response('unavailable', { status: 503 }))
      )
    ).rejects.toThrow(/catalog failed: HTTP 503/);
  });

  // Native AbortSignal.timeout bypasses Vitest's fake clock; exercise real fetch body cancellation.
  it('bounds stalled catalog body reads before queue work can remain blocked', async () => {
    expect(BENCHMARK_CATALOG_BODY_TIMEOUT_MS).toBe(10_000);
    let finishBody: ReturnType<typeof setTimeout> | undefined;
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"data":[');
      finishBody = setTimeout(() => response.end('{"id":"m"}]}'), 1_000);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local server port');
    try {
      await expect(
        fetchBenchmarkModelCatalog(
          { KILO_WEB_API_BASE_URL: `http://127.0.0.1:${address.port}` },
          undefined,
          { bodyTimeoutMs: 50 }
        )
      ).rejects.toMatchObject({ name: expect.stringMatching(/^(AbortError|TimeoutError)$/) });
    } finally {
      clearTimeout(finishBody);
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve()))
      );
    }
  }, 5_000);
});

describe('benchmark model catalog cache', () => {
  const env = { KILO_WEB_API_BASE_URL: 'https://app.test' };

  function countingFetch() {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return Response.json({ data: [{ id: `vendor/model-${calls}` }] });
    }) as typeof fetch;
    return { fetchImpl, calls: () => calls };
  }

  it('reuses the parsed catalog across sequential callers', async () => {
    const { fetchImpl, calls } = countingFetch();
    const parse = vi.spyOn(BenchmarkModelCatalogSchema, 'parse');
    const first = await fetchBenchmarkModelCatalog(env, fetchImpl);
    const second = await fetchBenchmarkModelCatalog(env, fetchImpl);
    expect(calls()).toBe(1);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  it('expires cached catalogs after the TTL window', async () => {
    const { fetchImpl, calls } = countingFetch();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    await fetchBenchmarkModelCatalog(env, fetchImpl);
    expect(calls()).toBe(1);
    now.mockReturnValue(1_000_000 + 29_999);
    await fetchBenchmarkModelCatalog(env, fetchImpl);
    expect(calls()).toBe(1);
    now.mockReturnValue(1_000_000 + 30_001);
    await fetchBenchmarkModelCatalog(env, fetchImpl);
    expect(calls()).toBe(2);
  });

  it('bounds the cache and evicts the least recently used catalog entry', async () => {
    const counts = new Map<string, number>();
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      const host = new URL(url).host;
      counts.set(host, (counts.get(host) ?? 0) + 1);
      return Response.json({ data: [{ id: 'vendor/model' }] });
    }) as typeof fetch;
    const load = (index: number) =>
      fetchBenchmarkModelCatalog({ KILO_WEB_API_BASE_URL: `https://app-${index}.test` }, fetchImpl);
    for (let index = 0; index < 32; index += 1) await load(index);
    await load(0);
    expect(counts.get('app-0.test')).toBe(1);
    for (let index = 32; index < 40; index += 1) await load(index);
    await load(0);
    await load(1);
    expect(counts.get('app-0.test')).toBe(1);
    expect(counts.get('app-1.test')).toBe(2);
    expect(counts.get('app-39.test')).toBe(1);
  });

  it('invalidates cached and in-flight lookups', async () => {
    const { fetchImpl, calls } = countingFetch();
    await fetchBenchmarkModelCatalog(env, fetchImpl);
    expect(calls()).toBe(1);
    invalidateBenchmarkModelCatalogCache();
    await fetchBenchmarkModelCatalog(env, fetchImpl);
    expect(calls()).toBe(2);

    let inFlightCalls = 0;
    let start!: () => void;
    const started = new Promise<void>(resolve => {
      start = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const inFlightFetch = (async () => {
      inFlightCalls += 1;
      start();
      await gate;
      return Response.json({ data: [{ id: 'vendor/model' }] });
    }) as typeof fetch;
    const inFlightEnv = { KILO_WEB_API_BASE_URL: 'https://in-flight.test' };
    const pending = fetchBenchmarkModelCatalog(inFlightEnv, inFlightFetch);
    await started;
    invalidateBenchmarkModelCatalogCache();
    release();
    await pending;
    await fetchBenchmarkModelCatalog(inFlightEnv, inFlightFetch);
    expect(inFlightCalls).toBe(2);
  });

  it('bypasses the cache when asked and refreshes it with the live catalog', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    fetchImpl
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'vendor/old' }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'vendor/new' }] }));
    expect((await fetchBenchmarkModelCatalog(env, fetchImpl)).data[0]?.id).toBe('vendor/old');
    const bypassed = await fetchBenchmarkModelCatalog(env, fetchImpl, { bypassCache: true });
    expect(bypassed.data[0]?.id).toBe('vendor/new');
    expect((await fetchBenchmarkModelCatalog(env, fetchImpl)).data[0]?.id).toBe('vendor/new');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('never caches failed fetches or schema parse failures', async () => {
    let httpCalls = 0;
    const httpFailure = (async () => {
      httpCalls += 1;
      return new Response('unavailable', { status: 503 });
    }) as typeof fetch;
    await expect(fetchBenchmarkModelCatalog(env, httpFailure)).rejects.toThrow('HTTP 503');
    await expect(fetchBenchmarkModelCatalog(env, httpFailure)).rejects.toThrow('HTTP 503');
    expect(httpCalls).toBe(2);

    let parseCalls = 0;
    const parseFailure = (async () => {
      parseCalls += 1;
      return Response.json({ data: 'not-an-array' });
    }) as typeof fetch;
    await expect(fetchBenchmarkModelCatalog(env, parseFailure)).rejects.toThrow();
    await expect(fetchBenchmarkModelCatalog(env, parseFailure)).rejects.toThrow();
    expect(parseCalls).toBe(2);
  });

  it('does not share in-flight catalog fetches across concurrent calls', async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let bothStarted!: () => void;
    const bothStartedPromise = new Promise<void>(resolve => {
      bothStarted = resolve;
    });
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 2) bothStarted();
      await gate;
      return Response.json({ data: [{ id: 'vendor/model' }] });
    }) as typeof fetch;
    const first = fetchBenchmarkModelCatalog(env, fetchImpl);
    const second = fetchBenchmarkModelCatalog(env, fetchImpl);
    await bothStartedPromise;
    release();
    await Promise.all([first, second]);
    expect(calls).toBe(2);
  });
});
