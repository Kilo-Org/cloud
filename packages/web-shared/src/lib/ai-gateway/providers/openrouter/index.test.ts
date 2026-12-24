import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { ai_gateway_metadata_cache } from '@kilocode/db/schema';
import { captureException, captureMessage } from '@sentry/nextjs';
import type * as Sentry from '@sentry/nextjs';
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { errorExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type * as UtilsServer from '@kilocode/web-shared/lib/utils.server';
import {
  buildAutoModelCatalogEntry,
  formatName,
  getEnhancedOpenRouterModels,
  getOpenRouterTranscriptionModels,
  getRawOpenRouterModels,
  OPENROUTER_CATALOGUE_MINIMUM_COUNTS,
  openRouterModelsMetadataSource,
  resetOpenRouterModelsCaches,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import type {
  GatewayModelMap,
  GatewayModelWithEndpoints,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import {
  cataloguePayload,
  createMockResponse,
  mockOpenRouterModels,
  withoutFillerModels,
} from '@kilocode/web-shared/tests/helpers/openrouter-models.helper';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import {
  AUTO_MODELS,
  AUTO_SMALL_TARGET_MODELS,
  KILO_AUTO_EFFICIENT_MODEL,
  ORG_AUTO_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import {
  modelNameWithRetirement,
  retirementDate,
  retirementNoteSuffix,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/retirement';
import {
  getDataCollectionRequiredModelIds,
  getProviderSlugsForModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type * as MapModelIdToVercelModule from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { getVercelModelIdOverrides } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { resolveCatalogVariant } from '@kilocode/web-shared/lib/ai-gateway/auto-model/resolution';
import { OpenRouterModelsResponseSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import type * as UnavailableModelsModule from '@kilocode/web-shared/lib/ai-gateway/unavailable-models';
import { getUnavailableModelIds } from '@kilocode/web-shared/lib/ai-gateway/unavailable-models';
import { getVercelOnlyCatalogModels } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/vercel-only-models';
import type * as CustomPricingConfigModule from '@kilocode/web-shared/lib/ai-gateway/custom-pricing-config';
import { getCustomPricingConfig } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing-config';
import { EMPTY_CUSTOM_PRICING_CONFIG } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing.constants';
import type * as PreferredProviderOrderConfigModule from '@kilocode/web-shared/lib/ai-gateway/providers/preferred-provider-order-config';
import { getPreferredProviderOrderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/preferred-provider-order-config';
import { EMPTY_PREFERRED_PROVIDER_ORDER_CONFIG } from '@kilocode/web-shared/lib/ai-gateway/providers/preferred-provider-order';
import type * as LatestAliasTargetsModule from '@kilocode/web-shared/lib/ai-gateway/providers/latest-alias-targets';
import { getLatestAliasTargets } from '@kilocode/web-shared/lib/ai-gateway/providers/latest-alias-targets';
import { getRuntimeGatewayRoutingConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-config';
import { getByokOnlyProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import type * as Enkrypt from '@kilocode/web-shared/lib/model-stats/enkrypt';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config', () => ({
  getByokOnlyProviders: jest.fn(async () => []),
}));

jest.mock('@kilocode/web-shared/lib/model-stats/enkrypt', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/model-stats/enkrypt'),
  getEnkryptBenchmarks: jest.fn(async () => null),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/routing-config', () => ({
  getRuntimeGatewayRoutingConfig: jest.fn(async () => ({ vercelOptOutModels: new Set() })),
}));

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<typeof Sentry>('@sentry/nextjs'),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<typeof UtilsServer>('@kilocode/web-shared/lib/utils.server'),
  errorExceptInTest: jest.fn(),
  warnExceptInTest: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-pricing-config', () => ({
  ...jest.requireActual<typeof CustomPricingConfigModule>(
    '@kilocode/web-shared/lib/ai-gateway/custom-pricing-config'
  ),
  getCustomPricingConfig: jest.fn(() =>
    Promise.resolve({ free_models: [] as string[], expensive_models: [] as string[] })
  ),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/preferred-provider-order-config', () => ({
  ...jest.requireActual<typeof PreferredProviderOrderConfigModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/preferred-provider-order-config'
  ),
  getPreferredProviderOrderConfig: jest.fn(() => Promise.resolve({ rules: [] })),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/unavailable-models', () => {
  const actual = jest.requireActual<typeof UnavailableModelsModule>(
    '@kilocode/web-shared/lib/ai-gateway/unavailable-models'
  );
  return { ...actual, getUnavailableModelIds: jest.fn(actual.getUnavailableModelIds) };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  getOpenRouterModelsMetadataFromDatabase: jest.fn(() => Promise.resolve({})),
  getVercelModelsMetadataFromDatabase: jest.fn(() => Promise.resolve({})),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/latest-alias-targets', () => ({
  ...jest.requireActual<typeof LatestAliasTargetsModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/latest-alias-targets'
  ),
  getLatestAliasTargets: jest.fn(() => Promise.resolve(new Map())),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel', () => ({
  ...jest.requireActual<typeof MapModelIdToVercelModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel'
  ),
  getVercelModelIdOverrides: jest.fn(() => Promise.resolve(new Map())),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel/vercel-only-models', () => ({
  getVercelOnlyCatalogModels: jest.fn(() => Promise.resolve([])),
}));

jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => ({
    getDataCollectionRequiredModelIds: jest.fn(() => Promise.resolve(new Set())),
    getProviderSlugsForModels: jest.fn((ids: readonly string[]) =>
      Promise.resolve(new Map(ids.map(id => [id, new Set<string>()])))
    ),
  })
);

const { getEnkryptBenchmarks } = jest.requireMock<typeof Enkrypt>(
  '@kilocode/web-shared/lib/model-stats/enkrypt'
);
const mockedGetEnkryptBenchmarks = jest.mocked(getEnkryptBenchmarks);

const originalFetch = global.fetch;

beforeEach(() => {
  resetOpenRouterModelsCaches();
});

function buildModel(overrides: Partial<OpenRouterCatalogModel> = {}): OpenRouterCatalogModel {
  return {
    id: 'vendor/model',
    name: 'Test Model',
    created: 1714000000,
    description: 'A test model',
    architecture: {
      input_modalities: ['text'],
      output_modalities: ['text'],
      tokenizer: 'other',
    },
    top_provider: {
      is_moderated: false,
    },
    pricing: {
      prompt: '0.000001',
      completion: '0.000005',
    },
    context_length: 32000,
    ...overrides,
  };
}

describe('formatName', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-17T00:00:00Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('does not derive a price marker from the catalog price', () => {
    const model = buildModel({ pricing: { prompt: '0.00003', completion: '0' } });
    expect(formatName(model, false)).toBe('Test Model');
  });

  it('appends ($$$$) to configured expensive models', () => {
    expect(formatName(buildModel(), true)).toBe('Test Model ($$$$)');
  });

  it('prefers the ($$$$) marker over (new) and parenthesized names', () => {
    const recentlyCreated = Math.floor(Date.now() / 1000) - 24 * 3600;
    expect(formatName(buildModel({ created: recentlyCreated }), true)).toBe('Test Model ($$$$)');
    expect(formatName(buildModel({ name: 'Test Model (preview)' }), true)).toBe(
      'Test Model (preview) ($$$$)'
    );
  });

  it('prefixes the name before appending the ($$$$) marker', () => {
    const model = buildModel({ id: 'openrouter/auto' });
    expect(formatName(model, true)).toBe('OpenRouter Test Model ($$$$)');
  });

  it('gives names that already end with a parenthesis no retirement date', () => {
    const model = buildModel({
      name: 'Test Model (free)',
      expiration_date: '2099-01-15',
    });
    expect(formatName(model, false)).toBe('Test Model (free)');
    expect(retirementDate(model)).toBeUndefined();
  });

  it('appends (new) for recently created models', () => {
    const recentlyCreated = Math.floor(Date.now() / 1000) - 24 * 3600;
    const model = buildModel({ created: recentlyCreated });
    expect(formatName(model, false)).toBe('Test Model (new)');
  });

  it('does not mark older models as new', () => {
    const createdLongAgo = Math.floor(Date.now() / 1000) - 30 * 24 * 3600;
    const model = buildModel({ created: createdLongAgo });
    expect(formatName(model, false)).toBe('Test Model');
  });

  it('does not mark recent latest aliases as new', () => {
    const recentlyCreated = Math.floor(Date.now() / 1000) - 24 * 3600;
    const model = buildModel({ id: '~vendor/model-latest', created: recentlyCreated });
    expect(formatName(model, false)).toBe('Test Model');
  });

  it('reports the retirement date when it is within one month', () => {
    const model = buildModel({ expiration_date: '2026-07-01' });
    expect(retirementDate(model)).toBe('2026-07-01');
    expect(formatName(model, false)).toBe('Test Model');
  });

  it('reports no retirement date when it is more than one month away', () => {
    const model = buildModel({ expiration_date: '2026-07-18' });
    expect(retirementDate(model)).toBeUndefined();
    expect(formatName(model, false)).toBe('Test Model');
  });

  it('prefers the retirement date over the (new) marker', () => {
    const recentlyCreated = Math.floor(Date.now() / 1000) - 24 * 3600;
    const model = buildModel({ created: recentlyCreated, expiration_date: '2026-07-01' });
    expect(formatName(model, false)).toBe('Test Model');
    expect(retirementDate(model)).toBe('2026-07-01');
  });

  it('keeps (new) when the retirement is more than one month away', () => {
    const recentlyCreated = Math.floor(Date.now() / 1000) - 24 * 3600;
    const model = buildModel({ created: recentlyCreated, expiration_date: '2026-07-18' });
    expect(formatName(model, false)).toBe('Test Model (new)');
    expect(retirementDate(model)).toBeUndefined();
  });

  it('returns the name unchanged when no markers apply', () => {
    const model = buildModel({ created: 0 });
    expect(formatName(model, false)).toBe('Test Model');
  });

  it('prefixes the name with OpenRouter for openrouter/ models without it', () => {
    const model = buildModel({ id: 'openrouter/auto', created: 0 });
    expect(formatName(model, false)).toBe('OpenRouter Test Model');
  });

  it('does not prefix the name when it already contains OpenRouter', () => {
    const model = buildModel({ id: 'openrouter/auto', name: 'OpenRouter Test Model', created: 0 });
    expect(formatName(model, false)).toBe('OpenRouter Test Model');
  });

  it('does not prefix the name for non-openrouter/ models', () => {
    const model = buildModel({ id: 'vendor/model', created: 0 });
    expect(formatName(model, false)).toBe('Test Model');
  });

  it('prefixes the name before appending markers', () => {
    const recentlyCreated = Math.floor(Date.now() / 1000) - 24 * 3600;
    const model = buildModel({ id: 'openrouter/auto', created: recentlyCreated });
    expect(formatName(model, false)).toBe('OpenRouter Test Model (new)');
  });
});

describe('retirement note', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-06-17T00:00:00Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('builds the English note the web shows', () => {
    expect(retirementNoteSuffix('2026-07-01')).toBe(' (retires Jul 1)');
  });

  it('builds no note without a date', () => {
    expect(retirementNoteSuffix(undefined)).toBe('');
    expect(retirementNoteSuffix('')).toBe('');
  });

  it('appends the web note to the name', () => {
    expect(modelNameWithRetirement({ name: 'Test Model', retires_on: '2026-07-01' })).toBe(
      'Test Model (retires Jul 1)'
    );
  });

  it('leaves the name alone without a date', () => {
    expect(modelNameWithRetirement({ name: 'Test Model' })).toBe('Test Model');
  });

  it('normalizes a timestamp-shaped expiration date to its UTC day', () => {
    expect(retirementDate(buildModel({ expiration_date: '2026-07-01T12:00:00Z' }))).toBe(
      '2026-07-01'
    );
  });
});

describe('auto models', () => {
  beforeEach(() => {
    jest
      .mocked(getProviderSlugsForModels)
      .mockImplementation(async ids => new Map(ids.map(id => [id, new Set<string>()])));
    global.fetch = jest.fn(() =>
      Promise.resolve(
        createMockResponse({
          jsonData: cataloguePayload([]),
        })
      )
    ) as unknown as typeof fetch;
  });

  afterEach(() => {
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({});
    jest.mocked(getByokOnlyProviders).mockResolvedValue([]);
    global.fetch = originalFetch;
  });

  it('includes kilo-auto/efficient in the public model list', async () => {
    const models = await getEnhancedOpenRouterModels({ countryCode: null });

    expect(models.data.some(model => model.id === KILO_AUTO_EFFICIENT_MODEL.id)).toBe(true);
  });

  it('caches authenticated catalog requests in memory and bypasses the framework data cache', async () => {
    await getEnhancedOpenRouterModels({ countryCode: null });
    await getEnhancedOpenRouterModels({ countryCode: null });

    const catalogCalls = jest
      .mocked(global.fetch)
      .mock.calls.filter(([url]) => url === 'https://openrouter.ai/api/v1/models');
    expect(catalogCalls).toEqual([
      [
        'https://openrouter.ai/api/v1/models',
        expect.objectContaining({
          method: 'GET',
          cache: 'no-store',
          headers: expect.objectContaining({ Authorization: expect.stringMatching(/^Bearer /) }),
        }),
      ],
    ]);
    expect(catalogCalls[0]?.[1]).not.toHaveProperty('next');
  });

  it('starts loading model-list inputs while the raw catalog fetch is still pending', async () => {
    const response = Promise.withResolvers<Response>();
    global.fetch = jest.fn(() => response.promise) as unknown as typeof fetch;
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockClear();
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValueOnce({});

    const pending = getEnhancedOpenRouterModels({ countryCode: null });

    for (
      let i = 0;
      i < 20 && jest.mocked(getOpenRouterModelsMetadataFromDatabase).mock.calls.length === 0;
      i++
    ) {
      await Promise.resolve();
    }
    expect(getOpenRouterModelsMetadataFromDatabase).toHaveBeenCalledTimes(1);

    response.resolve(createMockResponse({ jsonData: cataloguePayload([buildModel()]) }));
    await expect(pending).resolves.toMatchObject({ data: expect.any(Array) });
  });

  it('starts the Enkrypt snapshot while the raw catalog fetch is still pending', async () => {
    const response = Promise.withResolvers<Response>();
    global.fetch = jest.fn(() => response.promise) as unknown as typeof fetch;
    mockedGetEnkryptBenchmarks.mockClear();

    const pending = getEnhancedOpenRouterModels({ countryCode: null });

    for (let i = 0; i < 20 && jest.mocked(global.fetch).mock.calls.length === 0; i++) {
      await Promise.resolve();
    }
    expect(mockedGetEnkryptBenchmarks).toHaveBeenCalledTimes(1);

    response.resolve(createMockResponse({ jsonData: cataloguePayload([buildModel()]) }));
    await expect(pending).resolves.toMatchObject({ data: expect.any(Array) });
  });

  it('skips the Enkrypt snapshot when the caller folds it in at its own boundary', async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve(createMockResponse({ jsonData: cataloguePayload([buildModel()]) }))
    ) as unknown as typeof fetch;
    mockedGetEnkryptBenchmarks.mockClear();

    await getEnhancedOpenRouterModels({ countryCode: null, includeEnkrypt: false });

    expect(mockedGetEnkryptBenchmarks).not.toHaveBeenCalled();
  });

  it.each([undefined, { name: 'Current model', slug: 'vendor/current' }])(
    'validates raw upstream models with alias_target %j without falling back to unparsed data',
    async aliasTarget => {
      global.fetch = jest.fn(() =>
        Promise.resolve(
          createMockResponse({
            jsonData: cataloguePayload([
              {
                ...buildModel({ id: '~vendor/latest' }),
                alias_target: aliasTarget,
                canonical_slug: '~vendor/latest',
              },
            ]),
          })
        )
      ) as typeof fetch;

      const response = await getRawOpenRouterModels();
      expect(response.data[0]?.id).toBe('~vendor/latest');
      expect(response.data[0]?.alias_target).toBeUndefined();
      expect(response.data[0]).not.toHaveProperty('canonical_slug');
    }
  );

  it.each(['~vendor/latest', 'vendor/concrete'])(
    'does not publish an upstream alias target for %s without database alias metadata',
    async modelId => {
      global.fetch = jest.fn(() =>
        Promise.resolve(
          createMockResponse({
            jsonData: cataloguePayload([
              buildModel({ id: modelId, alias_target: 'vendor/upstream-only' }),
            ]),
          })
        )
      ) as typeof fetch;

      const response = await getEnhancedOpenRouterModels({ countryCode: null });
      const model = response.data.find(entry => entry.id === modelId);
      expect(model).toBeDefined();
      expect(model?.alias_target).toBeUndefined();
      expect(JSON.parse(JSON.stringify(model))).not.toHaveProperty('alias_target');
    }
  );

  it('publishes database alias targets only for alias entries and preserves them through validation', async () => {
    const alias = buildModel({ id: '~vendor/latest' });
    const target = buildModel({ id: 'vendor/current' });
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValueOnce({
      [alias.id]: {
        id: alias.id,
        name: alias.name,
        endpoints: [],
        alias_target: { slug: target.id },
      },
      [target.id]: {
        id: target.id,
        name: target.name,
        endpoints: [],
        alias_target: { slug: 'vendor/ignored' },
      },
    });
    jest
      .mocked(getProviderSlugsForModels)
      .mockImplementation(
        async ids =>
          new Map(
            ids.map(id => [
              id,
              id === target.id
                ? new Set(['Google-Vertex', 'google-ai-studio'])
                : new Set(['deepinfra']),
            ])
          )
      );
    global.fetch = jest.fn(() =>
      Promise.resolve(
        createMockResponse({
          jsonData: cataloguePayload([
            { ...alias, alias_target: { name: 'Upstream model', slug: 'vendor/upstream' } },
            { ...target, alias_target: 'vendor/upstream' },
          ]),
        })
      )
    ) as unknown as typeof fetch;

    const response = OpenRouterModelsResponseSchema.parse(
      await getEnhancedOpenRouterModels({ countryCode: null })
    );
    expect(response.data.find(model => model.id === alias.id)?.alias_target).toBe(target.id);
    expect(response.data.find(model => model.id === target.id)?.alias_target).toBeUndefined();
    expect(response.data.find(model => model.id === alias.id)?.inference_provider_ids).toEqual([
      'google-vertex',
      'google-ai-studio',
    ]);
    expect(response.data.find(model => model.id === target.id)?.inference_provider_ids).toEqual([
      'google-vertex',
      'google-ai-studio',
    ]);
  });

  it('takes the smaller eligible gateway maximum per limit for a mapped model and its alias', async () => {
    const target = buildModel({
      id: 'qwen/current',
      top_provider: { is_moderated: true, context_length: 32000, max_completion_tokens: 4096 },
    });
    const alias = buildModel({ id: '~qwen/latest' });
    global.fetch = jest.fn(async () =>
      createMockResponse({ jsonData: cataloguePayload([alias, target]) })
    ) as typeof fetch;
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValueOnce({
      [alias.id]: {
        id: alias.id,
        name: alias.name,
        endpoints: [],
        alias_target: { slug: target.id },
      },
      [target.id]: {
        id: target.id,
        name: target.name,
        endpoints: [
          { tag: 'first', context_length: 32_000, max_completion_tokens: 4096 },
          { tag: 'second', status: 0, context_length: 1_048_576, max_completion_tokens: 943_718 },
          { tag: 'together/fp8', max_completion_tokens: 1_048_576 },
          { tag: 'offline', status: -1, max_completion_tokens: 1_048_576 },
        ],
      },
    });
    jest.mocked(getByokOnlyProviders).mockResolvedValue(['together']);
    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValueOnce({
      'alibaba/current': {
        id: 'alibaba/current',
        name: target.name,
        type: 'language',
        endpoints: [
          { provider_name: 'first', context_length: 64_000, max_completion_tokens: 8192 },
          { provider_name: 'second', context_length: 1_000_000, max_completion_tokens: 1_000_000 },
          { provider_name: 'togetherai', context_length: 1_048_576 },
          { provider_name: 'offline', status: -2, context_length: 1_048_576 },
        ],
        context_window: 1_048_576,
        max_tokens: 262144,
      },
    });

    const { data } = await getEnhancedOpenRouterModels({ countryCode: null });
    for (const model of [target, alias]) {
      expect(data.find(entry => entry.id === model.id)).toMatchObject({
        context_length: 1_000_000,
        top_provider: {
          is_moderated: model.top_provider.is_moderated,
          context_length: 1_000_000,
          max_completion_tokens: 943_718,
        },
      });
    }
    expect(
      (await getRawOpenRouterModels()).data.find(entry => entry.id === target.id)
    ).toMatchObject(target);
  });

  it('uses the mapped Vercel limits for a free ID without advertising paid rates', async () => {
    const model = buildModel({
      id: 'vendor/model:free',
      pricing: { prompt: '0', completion: '0' },
    });
    global.fetch = jest.fn(async () =>
      createMockResponse({ jsonData: cataloguePayload([model]) })
    ) as typeof fetch;
    jest
      .mocked(getVercelModelIdOverrides)
      .mockResolvedValueOnce(new Map([[model.id, 'vendor/paid']]));
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValueOnce({
      [model.id]: {
        id: model.id,
        name: model.name,
        endpoints: [{ context_length: 128_000, max_completion_tokens: 32_000 }],
      },
    });
    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValueOnce({
      'vendor/paid': {
        id: 'vendor/paid',
        name: model.name,
        type: 'language',
        pricing: { input: '1', output: '2' },
        endpoints: [{ context_length: 64_000, max_completion_tokens: 8192 }],
      },
    });
    const { data } = await getEnhancedOpenRouterModels({ countryCode: null });
    expect(data.find(entry => entry.id === model.id)).toMatchObject({
      pricing: model.pricing,
      context_length: 64_000,
      top_provider: { context_length: 64_000, max_completion_tokens: 8192 },
    });
  });

  it.each([
    { openRouterContext: 128_000, context: 32_000, output: 16_000 },
    { openRouterContext: 8192, context: 8192, output: 8192 },
  ])(
    'bounds output by the smaller of the Vercel model window and $openRouterContext OpenRouter context',
    async ({ openRouterContext, context, output }) => {
      const model = buildModel();
      global.fetch = jest.fn(async () =>
        createMockResponse({ jsonData: cataloguePayload([model]) })
      ) as typeof fetch;
      const stored = { id: model.id, name: model.name };
      jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValueOnce({
        [model.id]: { ...stored, endpoints: [{ tag: 'one', context_length: openRouterContext }] },
      });
      jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValueOnce({
        [model.id]: {
          ...stored,
          type: 'language',
          context_window: 32_000,
          max_tokens: 4096,
          endpoints: [{ provider_name: 'two', max_completion_tokens: 16_000 }],
        },
      });
      const { data } = await getEnhancedOpenRouterModels({ countryCode: null });
      expect(data.find(entry => entry.id === model.id)).toMatchObject({
        context_length: context,
        top_provider: { context_length: context, max_completion_tokens: output },
      });
    }
  );

  it('counts a serving Vercel endpoint with scheduled deprecation', async () => {
    const model = buildModel();
    global.fetch = jest.fn(async () =>
      createMockResponse({ jsonData: cataloguePayload([model]) })
    ) as typeof fetch;
    const stored = { id: model.id, name: model.name };
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValueOnce({
      [model.id]: {
        ...stored,
        endpoints: [{ context_length: 1_048_576, max_completion_tokens: 65_536 }],
      },
    });
    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValueOnce({
      [model.id]: {
        ...stored,
        type: 'language',
        endpoints: [
          {
            provider_name: 'vertex',
            status: 1,
            context_length: 1_000_000,
            max_completion_tokens: 65_535,
          },
        ],
      },
    });
    const { data } = await getEnhancedOpenRouterModels({ countryCode: null });
    expect(data.find(entry => entry.id === model.id)).toMatchObject({
      context_length: 1_000_000,
      top_provider: { max_completion_tokens: 65_535 },
    });
  });

  it.each([
    { parameters: ['tools'], expected: 16_384 },
    { parameters: ['temperature'], expected: 24_576 },
  ])(
    'excludes opt-in tiers and honors model capabilities: $parameters',
    async ({ parameters, expected }) => {
      const model = buildModel({ supported_parameters: parameters, context_length: 40_960 });
      global.fetch = jest.fn(async () =>
        createMockResponse({ jsonData: cataloguePayload([model]) })
      ) as typeof fetch;
      jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValueOnce({
        [model.id]: {
          id: model.id,
          name: model.name,
          endpoints: [
            { tag: 'one/fp8/flex', supports_tools: true, max_completion_tokens: 36_864 },
            { tag: 'one/fp8/priority', supports_tools: true, max_completion_tokens: 36_864 },
            { tag: 'one/fp8', supports_tools: true, max_completion_tokens: 16_384 },
            { tag: 'two/int4', supports_tools: false, max_completion_tokens: 24_576 },
          ],
        },
      });
      const { data } = await getEnhancedOpenRouterModels({ countryCode: null });
      expect(data.find(entry => entry.id === model.id)?.top_provider.max_completion_tokens).toBe(
        expected
      );
    }
  );

  it.each([
    { context_window: 16000, max_tokens: undefined, optOut: false, context: 16000, output: 4096 },
    { context_window: undefined, max_tokens: 8192, optOut: false, context: 32000, output: 8192 },
    { context_window: 16000, max_tokens: 8192, optOut: true, context: 32000, output: 4096 },
  ])(
    'uses independent limits from the default gateway: %j',
    async ({ context_window, max_tokens, optOut, context, output }) => {
      const model = buildModel({
        top_provider: { is_moderated: false, context_length: 32000, max_completion_tokens: 4096 },
      });
      global.fetch = jest.fn(async () =>
        createMockResponse({ jsonData: cataloguePayload([model]) })
      ) as typeof fetch;
      const stored = { id: model.id, name: model.name, endpoints: [] };
      jest
        .mocked(getOpenRouterModelsMetadataFromDatabase)
        .mockResolvedValueOnce({ [model.id]: stored });
      jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValueOnce({
        [model.id]: { ...stored, type: 'language', context_window, max_tokens },
      });
      if (optOut) {
        jest
          .mocked(getRuntimeGatewayRoutingConfig)
          .mockResolvedValueOnce({ vercelOptOutModels: new Set([model.id]) });
      }
      const { data } = await getEnhancedOpenRouterModels({ countryCode: null });
      expect(data.find(entry => entry.id === model.id)).toMatchObject({
        context_length: context,
        top_provider: { context_length: context, max_completion_tokens: output },
      });
    }
  );

  it.each([
    { source: 'model', provider: 'missing', prompt: '0.000002', completion: '0.000008' },
    {
      source: 'preferred endpoint',
      provider: 'novita',
      prompt: '0.000003',
      completion: '0.000009',
    },
  ])(
    'keeps auxiliary rates when using Vercel $source pricing',
    async ({ provider, prompt, completion }) => {
      const auxiliary = {
        image: '0.000004',
        request: '0.001',
        web_search: '0.014',
        internal_reasoning: '0.000006',
        input_cache_write: '0.0000005',
      };
      const model = buildModel({
        pricing: {
          ...auxiliary,
          prompt: '0.000001',
          completion: '0.000005',
          input_cache_read: '0.0000001',
        },
      });
      global.fetch = jest.fn(async () =>
        createMockResponse({ jsonData: cataloguePayload([model]) })
      ) as typeof fetch;
      jest.mocked(getPreferredProviderOrderConfig).mockResolvedValueOnce({
        rules: [{ includes: [model.id], providers: [provider] }],
      });
      jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValueOnce({
        [model.id]: {
          id: model.id,
          name: model.name,
          endpoints: [{ tag: 'other', pricing: model.pricing }],
        },
      });
      jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValueOnce({
        [model.id]: {
          id: model.id,
          name: model.name,
          type: 'language',
          pricing: { input: '0.000002', output: '0.000008', input_cache_read: '0' },
          endpoints: [
            {
              provider_name: 'novita',
              pricing: { prompt: '0.000003', completion: '0.000009', input_cache_read: '0' },
            },
          ],
        },
      });

      const response = OpenRouterModelsResponseSchema.parse(
        await getEnhancedOpenRouterModels({ countryCode: null })
      );
      expect(response.data.find(entry => entry.id === model.id)?.pricing).toEqual({
        ...auxiliary,
        prompt,
        completion,
        input_cache_read: '0',
      });
    }
  );

  it('publishes normalized endpoint identities and preserves the public schema field', async () => {
    jest.mocked(getProviderSlugsForModels).mockClear();
    jest
      .mocked(getProviderSlugsForModels)
      .mockImplementation(
        async ids =>
          new Map(
            ids.map(id => [id, new Set(['DeepInfra/fp8', 'Fireworks', 'Together', 'deepinfra'])])
          )
      );
    global.fetch = jest.fn(() =>
      Promise.resolve(createMockResponse({ jsonData: cataloguePayload([buildModel()]) }))
    ) as typeof fetch;

    const response = OpenRouterModelsResponseSchema.parse(
      await getEnhancedOpenRouterModels({ countryCode: null })
    );
    expect(
      response.data.find(model => model.id === 'vendor/model')?.inference_provider_ids
    ).toEqual(['deepinfra', 'fireworks', 'together']);
    expect(getProviderSlugsForModels).toHaveBeenCalledTimes(1);
  });

  it('does not infer an upstream from the model author when metadata is missing', async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve(createMockResponse({ jsonData: cataloguePayload([buildModel()]) }))
    ) as typeof fetch;

    const response = await getEnhancedOpenRouterModels({ countryCode: null });
    expect(
      response.data.find(model => model.id === 'vendor/model')?.inference_provider_ids
    ).toEqual([]);
  });

  it('hides models reported as unavailable', async () => {
    jest.mocked(getUnavailableModelIds).mockResolvedValueOnce(new Set(['vendor/unavailable']));
    global.fetch = jest.fn(() =>
      Promise.resolve(
        createMockResponse({
          jsonData: cataloguePayload([buildModel(), buildModel({ id: 'vendor/unavailable' })]),
        })
      )
    ) as unknown as typeof fetch;

    const models = await getEnhancedOpenRouterModels({ countryCode: null });

    expect(models.data.some(model => model.id === 'vendor/model')).toBe(true);
    expect(models.data.some(model => model.id === 'vendor/unavailable')).toBe(false);
  });

  it('hides the hard-coded unavailable Gemma model', async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve(
        createMockResponse({
          jsonData: cataloguePayload([buildModel({ id: AUTO_SMALL_TARGET_MODELS.free })]),
        })
      )
    ) as unknown as typeof fetch;

    const models = await getEnhancedOpenRouterModels({ countryCode: null });

    expect(models.data.some(model => model.id === AUTO_SMALL_TARGET_MODELS.free)).toBe(false);
  });

  it('excludes OpenRouter batch variants from the public model list', async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve(
        createMockResponse({
          jsonData: cataloguePayload([buildModel(), buildModel({ id: 'vendor/model:batch' })]),
        })
      )
    ) as unknown as typeof fetch;

    const models = await getEnhancedOpenRouterModels({ countryCode: null });

    expect(models.data.some(model => model.id === 'vendor/model')).toBe(true);
    expect(models.data.some(model => model.id === 'vendor/model:batch')).toBe(false);
  });
});

describe('Vercel-only models', () => {
  const vercelOnlyModel = buildModel({ id: 'vendor/vercel-only', name: 'Vendor: Vercel Only' });

  function vercelCatalogArguments() {
    const catalogModels = jest.mocked(getVercelOnlyCatalogModels);
    expect(catalogModels).toHaveBeenCalledTimes(1);
    const [options] = catalogModels.mock.calls.at(-1) ?? [];
    if (!options) throw new Error('Expected getVercelOnlyCatalogModels to be called');
    return {
      ...options,
      openRouterModels: withoutFillerModels(options.openRouterModels ?? []),
      listedOpenRouterModels: withoutFillerModels(options.listedOpenRouterModels ?? []),
    };
  }

  beforeEach(() => {
    jest.mocked(getVercelOnlyCatalogModels).mockClear();
    global.fetch = jest.fn(() =>
      Promise.resolve(createMockResponse({ jsonData: cataloguePayload([buildModel()]) }))
    ) as unknown as typeof fetch;
    jest.mocked(getVercelOnlyCatalogModels).mockResolvedValueOnce([vercelOnlyModel]);
    jest
      .mocked(getProviderSlugsForModels)
      .mockImplementation(
        async ids =>
          new Map(
            ids.map(id => [
              id,
              new Set(id === vercelOnlyModel.id ? ['amazon-bedrock', 'vendor'] : []),
            ])
          )
      );
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({});
    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue({});
    jest
      .mocked(getProviderSlugsForModels)
      .mockImplementation(async ids => new Map(ids.map(id => [id, new Set<string>()])));
  });

  it('lists them after the OpenRouter models with their snapshot providers', async () => {
    const models = await getEnhancedOpenRouterModels({ countryCode: null });

    expect(vercelCatalogArguments()).toEqual({
      openRouterModels: [expect.objectContaining({ id: 'vendor/model' })],
      listedOpenRouterModels: [expect.objectContaining({ id: 'vendor/model' })],
      openRouterMetadata: {},
    });
    const ids = withoutFillerModels(models.data).map(model => model.id);
    expect(ids.indexOf('vendor/vercel-only')).toBe(ids.indexOf('vendor/model') + 1);
    expect(models.data.find(model => model.id === 'vendor/vercel-only')).toMatchObject({
      name: 'Vendor: Vercel Only',
      inference_provider_ids: ['amazon-bedrock', 'vendor'],
      isFree: false,
    });
  });

  it('marks a recently released Vercel-only model as new', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue((vercelOnlyModel.created + 3600) * 1000);
    try {
      const models = await getEnhancedOpenRouterModels({ countryCode: null });

      expect(models.data.find(model => model.id === vercelOnlyModel.id)?.name).toBe(
        'Vendor: Vercel Only (new)'
      );
    } finally {
      now.mockRestore();
    }
  });

  it('only compares Vercel-only names against the OpenRouter models the catalog lists', async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve(
        createMockResponse({
          jsonData: cataloguePayload([
            buildModel(),
            buildModel({ id: 'vendor/model:batch', name: 'Vendor: Batch' }),
          ]),
        })
      )
    ) as unknown as typeof fetch;

    await getEnhancedOpenRouterModels({ countryCode: null });

    expect(vercelCatalogArguments()).toEqual({
      openRouterModels: [
        expect.objectContaining({ id: 'vendor/model' }),
        expect.objectContaining({ id: 'vendor/model:batch' }),
      ],
      listedOpenRouterModels: [expect.objectContaining({ id: 'vendor/model' })],
      openRouterMetadata: {},
    });
  });

  it('advertises Vercel reasoning variants that request-time variant resolution accepts', async () => {
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({
      'vendor/model': { id: 'vendor/model', name: 'Test Model', endpoints: [] },
    });
    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue({
      [vercelOnlyModel.id]: {
        id: vercelOnlyModel.id,
        name: 'Vercel Only',
        type: 'language',
        context_window: 32_000,
        modalities: { input: ['text'], output: ['text'] },
        pricing: { input: '0.000001', output: '0.000005' },
        reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high'] }],
        endpoints: [{ provider_name: 'vendor' }],
      },
    });

    const models = await getEnhancedOpenRouterModels({ countryCode: null });
    const variants =
      models.data.find(model => model.id === vercelOnlyModel.id)?.opencode?.variants ?? {};

    expect(Object.keys(variants)).toEqual(['low', 'medium', 'high']);
    for (const [variant, settings] of Object.entries(variants)) {
      expect(await resolveCatalogVariant(vercelOnlyModel.id, variant)).toEqual({
        model: vercelOnlyModel.id,
        reasoning: settings.reasoning,
      });
    }
  });

  it("prices them at the preferred provider's Vercel endpoint peak price", async () => {
    jest.mocked(getPreferredProviderOrderConfig).mockResolvedValue({
      rules: [{ includes: ['vendor/'], providers: ['together'] }],
    });
    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue({
      [vercelOnlyModel.id]: {
        id: vercelOnlyModel.id,
        name: 'Vercel Only',
        type: 'language',
        endpoints: [
          { provider_name: 'deepinfra', pricing: { prompt: '0.000009', completion: '0.000009' } },
          {
            provider_name: 'togetherai',
            pricing: { prompt: '0.000002', completion: '0.00001', peak_pricing: { multiplier: 2 } },
          },
        ],
      },
    });

    try {
      const models = await getEnhancedOpenRouterModels({ countryCode: null });

      expect(models.data.find(model => model.id === vercelOnlyModel.id)?.pricing).toMatchObject({
        prompt: '0.000004000000',
        completion: '0.000020000000',
      });
    } finally {
      jest.mocked(getPreferredProviderOrderConfig).mockResolvedValue({ rules: [] });
    }
  });

  it('hides unavailable ones', async () => {
    jest.mocked(getUnavailableModelIds).mockResolvedValueOnce(new Set([vercelOnlyModel.id]));

    const models = await getEnhancedOpenRouterModels({ countryCode: null });

    expect(models.data.some(model => model.id === vercelOnlyModel.id)).toBe(false);
  });
});

describe('alias pricing', () => {
  const alias = buildModel({
    id: '~vendor/family-latest',
    name: 'Vendor: Family Latest',
    description: 'Always the newest family model',
    context_length: 64_000,
    pricing: { prompt: '0.000003', completion: '0.000006' },
  });
  const target = buildModel({
    id: 'vendor/family-0101',
    name: 'Vendor: Family',
    pricing: { prompt: '0.0000025', completion: '0.0000055' },
  });
  const firstRoutePricing = { prompt: '0.000002', completion: '0.000004' };
  const preferredRoutePricing = { prompt: '0.0000005', completion: '0.0000015' };

  async function getCatalog(catalog: OpenRouterCatalogModel[] = [alias, target]) {
    global.fetch = jest.fn(() =>
      Promise.resolve(createMockResponse({ jsonData: cataloguePayload(catalog) }))
    ) as unknown as typeof fetch;
    const models = await getEnhancedOpenRouterModels({ countryCode: null });
    return (id: string) => models.data.find(model => model.id === id);
  }

  const aliasMetadata: GatewayModelMap = {
    [alias.id]: {
      id: alias.id,
      name: alias.name,
      endpoints: [{ tag: 'first-route', pricing: firstRoutePricing }],
      alias_target: { slug: target.id },
    },
    [target.id]: {
      id: target.id,
      name: target.name,
      endpoints: [
        { tag: 'first-route', pricing: firstRoutePricing },
        { tag: 'preferred-route', pricing: preferredRoutePricing },
      ],
    },
  };

  beforeEach(() => {
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue(aliasMetadata);
    // The rule matches the target id but not the alias id.
    jest.mocked(getPreferredProviderOrderConfig).mockResolvedValue({
      rules: [{ includes: [target.id], providers: ['preferred-route'] }],
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({});
    jest
      .mocked(getPreferredProviderOrderConfig)
      .mockResolvedValue(EMPTY_PREFERRED_PROVIDER_ORDER_CONFIG);
  });

  it("shows the target's preferred route price on the alias and keeps the alias identity", async () => {
    const model = await getCatalog();

    expect(model(target.id)?.pricing).toEqual(preferredRoutePricing);
    expect(model(alias.id)).toMatchObject({
      id: alias.id,
      name: alias.name,
      description: `${alias.description}\n\nThis alias currently points to ${target.name} (\`${target.id}\`).`,
      context_length: alias.context_length,
      alias_target: target.id,
      pricing: preferredRoutePricing,
    });
  });

  it('names the pending target of an alias and roughly when it switches', async () => {
    jest.mocked(getLatestAliasTargets).mockResolvedValueOnce(
      new Map([
        [
          alias.id,
          {
            alias: alias.id,
            target: target.id,
            pending: {
              target: 'vendor/family-0202',
              effective_at: new Date(Date.now() + 3 * 60 * 60 * 1000 + 60_000).toISOString(),
            },
          },
        ],
      ])
    );

    const model = await getCatalog();

    expect(model(alias.id)?.description).toBe(
      `${alias.description}\n\nThis alias currently points to ${target.name} (\`${target.id}\`). It will switch to \`vendor/family-0202\` in approximately 3 hours.`
    );
  });

  it('keeps the alias price when the target is not in the upstream catalog', async () => {
    const model = await getCatalog([alias]);

    expect(model(target.id)).toBeUndefined();
    expect(model(alias.id)).toMatchObject({
      alias_target: target.id,
      pricing: alias.pricing,
    });
  });

  it('keeps the alias price when the target is unavailable', async () => {
    jest.mocked(getUnavailableModelIds).mockResolvedValueOnce(new Set([target.id]));

    const model = await getCatalog();

    expect(model(target.id)).toBeUndefined();
    expect(model(alias.id)?.pricing).toEqual(alias.pricing);
  });
});

describe('alias catalog flags', () => {
  const freeTarget = buildModel({
    id: 'vendor/model:free',
    pricing: { prompt: '0', completion: '0' },
  });
  const paidTarget = buildModel({ id: 'vendor/paid-model' });
  const freeTargetAlias = buildModel({
    id: '~vendor/free-latest',
    pricing: { prompt: '0', completion: '0' },
  });
  const paidTargetAlias = buildModel({ id: '~vendor/paid-latest' });

  beforeEach(() => {
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({
      [freeTargetAlias.id]: {
        id: freeTargetAlias.id,
        name: freeTargetAlias.name,
        endpoints: [],
        alias_target: { slug: freeTarget.id },
      },
      [freeTarget.id]: { id: freeTarget.id, name: freeTarget.name, endpoints: [] },
      [paidTargetAlias.id]: {
        id: paidTargetAlias.id,
        name: paidTargetAlias.name,
        endpoints: [],
        alias_target: { slug: paidTarget.id },
      },
      [paidTarget.id]: { id: paidTarget.id, name: paidTarget.name, endpoints: [] },
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({});
  });

  it('keeps an ordinary alias to a free model out of the free class', async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve(
        createMockResponse({
          jsonData: cataloguePayload([freeTargetAlias, freeTarget, paidTargetAlias, paidTarget]),
        })
      )
    ) as unknown as typeof fetch;

    const models = await getEnhancedOpenRouterModels({ countryCode: null });

    expect(models.data.find(model => model.id === freeTargetAlias.id)).toMatchObject({
      isFree: false,
      mayTrainOnYourPrompts: true,
    });
    expect(models.data.find(model => model.id === freeTarget.id)).toMatchObject({
      isFree: true,
      mayTrainOnYourPrompts: true,
    });
    expect(models.data.find(model => model.id === paidTargetAlias.id)).toMatchObject({
      isFree: false,
      mayTrainOnYourPrompts: false,
    });
  });

  it('does not advertise free access when a free alias has a known paid target', async () => {
    const alias = buildModel({ id: '~vendor/latest-free' });
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({
      [alias.id]: {
        id: alias.id,
        name: alias.name,
        endpoints: [],
        alias_target: { slug: paidTarget.id },
      },
      [paidTarget.id]: { id: paidTarget.id, name: paidTarget.name, endpoints: [] },
    });
    global.fetch = jest.fn(async () =>
      createMockResponse({
        jsonData: cataloguePayload([alias, paidTarget]),
      })
    ) as unknown as typeof fetch;

    const models = await getEnhancedOpenRouterModels({ countryCode: null });
    expect(models.data.find(model => model.id === alias.id)?.isFree).toBe(false);
  });

  it('reports the training flag of the model an alias serves', async () => {
    jest.mocked(getDataCollectionRequiredModelIds).mockResolvedValueOnce(new Set([paidTarget.id]));
    global.fetch = jest.fn(() =>
      Promise.resolve(
        createMockResponse({
          jsonData: cataloguePayload([freeTargetAlias, freeTarget, paidTargetAlias, paidTarget]),
        })
      )
    ) as unknown as typeof fetch;

    const models = await getEnhancedOpenRouterModels({ countryCode: null });

    // The listing reports one training flag per served model, whatever id the row carries.
    expect(models.data.find(model => model.id === paidTargetAlias.id)).toMatchObject({
      isFree: false,
      mayTrainOnYourPrompts: true,
    });
    expect(models.data.find(model => model.id === paidTarget.id)).toMatchObject({
      isFree: false,
      mayTrainOnYourPrompts: true,
    });
  });

  it('marks configured expensive targets and their aliases only when the target is paid', async () => {
    jest.mocked(getCustomPricingConfig).mockResolvedValue({
      free_models: [],
      expensive_models: [paidTarget.id, freeTarget.id],
    });
    global.fetch = jest.fn(() =>
      Promise.resolve(
        createMockResponse({
          jsonData: cataloguePayload([freeTargetAlias, freeTarget, paidTargetAlias, paidTarget]),
        })
      )
    ) as unknown as typeof fetch;

    const models = await getEnhancedOpenRouterModels({ countryCode: null }).finally(() =>
      jest.mocked(getCustomPricingConfig).mockResolvedValue(EMPTY_CUSTOM_PRICING_CONFIG)
    );
    const nameOf = (id: string) => models.data.find(model => model.id === id)?.name;

    expect(nameOf(paidTarget.id)).toBe('Test Model ($$$$)');
    expect(nameOf(paidTargetAlias.id)).toBe('Test Model ($$$$)');
    expect(nameOf(freeTarget.id)).toBe('Test Model');
    expect(nameOf(freeTargetAlias.id)).toBe('Test Model');
  });
});

describe.each(['minimax/minimax-m3:free', 'minimax/minimax-m2.7:free'])(
  'OpenRouter catalog inheritance for %s',
  modelId => {
    afterEach(() => {
      global.fetch = originalFetch;
    });

    it('preserves the upstream metadata without duplicating or suppressing the free model', async () => {
      const catalogModel = buildModel({
        id: modelId,
        name: 'OpenRouter catalog name',
        pricing: { prompt: '0', completion: '0' },
      });
      global.fetch = jest.fn(() =>
        Promise.resolve(createMockResponse({ jsonData: cataloguePayload([catalogModel]) }))
      ) as typeof fetch;

      const models = await getEnhancedOpenRouterModels({ countryCode: null });
      const matches = models.data.filter(entry => entry.id === modelId);

      expect(matches).toHaveLength(1);
      expect(matches[0]).toMatchObject({ ...catalogModel, isFree: true });
    });

    it('does not inject the model when OpenRouter omits it', async () => {
      global.fetch = jest.fn(() =>
        Promise.resolve(createMockResponse({ jsonData: cataloguePayload([]) }))
      ) as typeof fetch;

      const models = await getEnhancedOpenRouterModels({ countryCode: null });

      expect(models.data.some(model => model.id === modelId)).toBe(false);
    });
  }
);

describe('reasoning variants', () => {
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('adds no variants when a reasoning model has no reasoning metadata', async () => {
    const id = 'anthropic/claude-with-reasoning';
    global.fetch = jest.fn(() =>
      Promise.resolve(
        createMockResponse({
          jsonData: cataloguePayload([
            buildModel({ id, supported_parameters: ['max_tokens', 'tools', 'reasoning'] }),
          ]),
        })
      )
    ) as unknown as typeof fetch;

    const models = await getEnhancedOpenRouterModels({ countryCode: null });

    const model = models.data.find(candidate => candidate.id === id);
    expect(model?.opencode).toMatchObject({ ai_sdk_provider: 'anthropic' });
    expect(model?.opencode?.variants).toBeUndefined();
    expect(model?.opencode?.reasoning_options).toBeUndefined();
  });
});

describe('reasoning options', () => {
  const reasoningSupported = ['max_tokens', 'tools', 'reasoning', 'include_reasoning'];
  const openRouterReasoning: Record<string, GatewayModelWithEndpoints['reasoning']> = {
    'anthropic/claude-sonnet-4.6': {
      mandatory: false,
      supported_efforts: ['max', 'high', 'medium', 'low'],
    },
    'openai/gpt-5.5': {
      mandatory: false,
      supported_efforts: ['xhigh', 'high', 'medium', 'low', 'none'],
    },
    'google/gemini-3.1-pro-preview': {
      mandatory: true,
      supported_efforts: ['high', 'medium', 'low'],
    },
    'xiaomi/mimo-v2.5': { mandatory: false },
    'vendor/no-reasoning': undefined,
  };

  async function getCatalog() {
    jest
      .mocked(getOpenRouterModelsMetadataFromDatabase)
      .mockResolvedValue(
        Object.fromEntries(
          Object.entries(openRouterReasoning).map(([id, reasoning]) => [
            id,
            { id, name: id, reasoning, endpoints: [] },
          ])
        )
      );
    global.fetch = jest.fn(() =>
      Promise.resolve(
        createMockResponse({
          jsonData: cataloguePayload(
            Object.entries(openRouterReasoning).map(([id, reasoning]) =>
              buildModel({
                id,
                supported_parameters: reasoning ? reasoningSupported : ['max_tokens', 'tools'],
              })
            )
          ),
        })
      )
    ) as unknown as typeof fetch;
    const models = await getEnhancedOpenRouterModels({ countryCode: null });
    return (id: string) => models.data.find(model => model.id === id)?.opencode;
  }

  afterEach(() => {
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({});
    global.fetch = originalFetch;
  });

  it('serves Anthropic efforts next to unchanged variants', async () => {
    const opencode = await getCatalog();

    expect(JSON.stringify(opencode('anthropic/claude-sonnet-4.6'))).toBe(
      JSON.stringify({
        ai_sdk_provider: 'anthropic',
        variants: {
          none: { reasoning: { enabled: false, effort: 'none' } },
          low: { reasoning: { enabled: true, effort: 'low' }, verbosity: 'low' },
          medium: { reasoning: { enabled: true, effort: 'medium' }, verbosity: 'medium' },
          high: { reasoning: { enabled: true, effort: 'high' }, verbosity: 'high' },
          max: { reasoning: { enabled: true, effort: 'max' }, verbosity: 'max' },
        },
        reasoning_options: [{ type: 'effort', values: ['none', 'low', 'medium', 'high', 'max'] }],
      })
    );
  });

  it('serves OpenAI efforts', async () => {
    const opencode = await getCatalog();

    expect(opencode('openai/gpt-5.5')?.reasoning_options).toEqual([
      { type: 'effort', values: ['none', 'low', 'medium', 'high', 'xhigh'] },
    ]);
  });

  it('serves Gemini efforts without none when reasoning is mandatory', async () => {
    const opencode = await getCatalog();

    expect(opencode('google/gemini-3.1-pro-preview')?.reasoning_options).toEqual([
      { type: 'effort', values: ['low', 'medium', 'high'] },
    ]);
  });

  it('serves a toggle for models with on/off reasoning only', async () => {
    const opencode = await getCatalog();

    expect(Object.keys(opencode('xiaomi/mimo-v2.5')?.variants ?? {})).toEqual([
      'instant',
      'thinking',
    ]);
    expect(opencode('xiaomi/mimo-v2.5')?.reasoning_options).toEqual([{ type: 'toggle' }]);
  });

  it('omits reasoning options for models without variants', async () => {
    const opencode = await getCatalog();

    expect(opencode('vendor/no-reasoning')?.variants).toBeUndefined();
    expect(opencode('vendor/no-reasoning')?.reasoning_options).toBeUndefined();
  });

  it('omits reasoning options for kilo-auto models', async () => {
    const opencode = await getCatalog();

    for (const autoModel of AUTO_MODELS) {
      expect(opencode(autoModel.id)).toBeDefined();
      expect(opencode(autoModel.id)?.reasoning_options).toBeUndefined();
    }
    expect(buildAutoModelCatalogEntry(ORG_AUTO_MODEL).opencode?.reasoning_options).toBeUndefined();
  });

  it('pairs every non-auto model that has variants with reasoning options', async () => {
    const opencode = await getCatalog();

    for (const id of Object.keys(openRouterReasoning)) {
      const settings = opencode(id);
      expect(settings?.reasoning_options !== undefined).toBe(settings?.variants !== undefined);
    }
  });
});

describe('mayTrainOnYourPrompts', () => {
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('flags free models and models whose every provider trains on prompts', async () => {
    jest
      .mocked(getDataCollectionRequiredModelIds)
      .mockResolvedValueOnce(new Set(['meta/muse-spark-1.3-contributor']));
    global.fetch = jest.fn(() =>
      Promise.resolve(
        createMockResponse({
          jsonData: cataloguePayload([
            buildModel({ id: 'meta/muse-spark-1.3-contributor' }),
            buildModel({ id: 'meta/muse-spark-1.3' }),
            buildModel({ id: 'vendor/model:free', pricing: { prompt: '0', completion: '0' } }),
          ]),
        })
      )
    ) as unknown as typeof fetch;

    const models = await getEnhancedOpenRouterModels({ countryCode: null });
    const mayTrain = (id: string) =>
      models.data.find(model => model.id === id)?.mayTrainOnYourPrompts;

    expect(mayTrain('meta/muse-spark-1.3-contributor')).toBe(true);
    expect(mayTrain('meta/muse-spark-1.3')).toBe(false);
    expect(mayTrain('vendor/model:free')).toBe(true);
  });
});

describe('OpenRouter transcription model fetcher', () => {
  beforeEach(() => {
    global.fetch = jest.fn(() => {
      return Promise.resolve(
        createMockResponse({
          status: 200,
          statusText: 'OK',
          jsonData: mockOpenRouterModels,
        })
      );
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('fetches transcription models with output_modalities=transcription', async () => {
    await getOpenRouterTranscriptionModels();

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('output_modalities=transcription'),
      expect.any(Object)
    );
  });

  it('reuses the fetched transcription catalogue from memory', async () => {
    await getOpenRouterTranscriptionModels();
    await getOpenRouterTranscriptionModels();

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('live catalogue validation', () => {
  it('rejects a multiline credential on a cache miss without fetching or disclosing it', async () => {
    const { url } = openRouterModelsMetadataSource;
    await db.delete(ai_gateway_metadata_cache).where(eq(ai_gateway_metadata_cache.url, url));
    const previousReader = globalThis.__kilocodeServerSecretRead;
    const read = jest.fn<Promise<string>, [string, string]>(
      async () => 'catalogue-fixture-first\r\ncatalogue-fixture-second'
    );
    installServerSecretRead(read);
    global.fetch = jest.fn(async () => new Response('{}'));
    const warn = jest.mocked(warnExceptInTest);
    warn.mockClear();
    jest.mocked(errorExceptInTest).mockClear();
    jest.mocked(captureException).mockClear();
    jest.mocked(captureMessage).mockClear();

    try {
      await expect(getRawOpenRouterModels()).rejects.toThrow(
        /^Invalid provider credential header$/
      );
      expect(read).toHaveBeenCalledWith('OPENROUTER_API_KEY', expect.any(String));
      expect(global.fetch).not.toHaveBeenCalled();
      expect(warn.mock.calls).toEqual([
        [
          expect.stringContaining(
            `[cached-fetch] metadata-cache ${url} refresh failed: Invalid provider credential header;`
          ),
        ],
      ]);
      expect(warn.mock.calls.flat().join(' ')).not.toContain('catalogue-fixture-');
      expect(errorExceptInTest).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(captureMessage).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = previousReader;
    }
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('rejects a live models payload whose entry fails the schema instead of serving it', async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve(
        createMockResponse({
          jsonData: cataloguePayload([{ id: 'vendor/fabricated', name: 'Fabricated' }]),
        })
      )
    ) as unknown as typeof fetch;

    const error = await getRawOpenRouterModels().catch(thrown => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain('fewer than');
  });

  it('rejects a live models payload below the catalogue floor with the minimum-count error', async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve(createMockResponse({ jsonData: { data: [buildModel()] } }))
    ) as unknown as typeof fetch;

    await expect(getRawOpenRouterModels()).rejects.toThrow(
      `fewer than ${OPENROUTER_CATALOGUE_MINIMUM_COUNTS.models}`
    );
  });

  it('serves a live models payload of exactly the floor size unchanged', async () => {
    const payload = cataloguePayload([buildModel({ id: 'vendor/only-entry' })]);
    expect(payload.data).toHaveLength(OPENROUTER_CATALOGUE_MINIMUM_COUNTS.models);
    global.fetch = jest.fn(() =>
      Promise.resolve(createMockResponse({ jsonData: payload }))
    ) as unknown as typeof fetch;

    const response = await getRawOpenRouterModels();

    expect(response).toEqual(payload);
  });

  it('rejects a live transcription payload that fails the schema', async () => {
    const fakeLlmUrl = process.env.FAKE_LLM_URL;
    delete process.env.FAKE_LLM_URL;
    global.fetch = jest.fn(() =>
      Promise.resolve(
        createMockResponse({
          jsonData: { data: [{ id: 'vendor/fabricated', name: 'Fabricated' }] },
        })
      )
    ) as unknown as typeof fetch;

    try {
      await expect(getOpenRouterTranscriptionModels()).rejects.toThrow();
    } finally {
      if (fakeLlmUrl !== undefined) process.env.FAKE_LLM_URL = fakeLlmUrl;
    }
  });
});
