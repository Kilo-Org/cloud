import { describe, expect, test } from '@jest/globals';
import {
  injectVirtualModels,
  VIRTUAL_PROVIDER,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';
import { buildModelIdToProviderSlugsIndex } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import type {
  OpenRouterModel,
  OpenRouterProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import type { GatewayModelWithEndpoints } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';

const SONNET = 'anthropic/claude-sonnet-5';
const SONNET_LATEST = '~anthropic/claude-sonnet-latest';

function provider(slug: string): OpenRouterProvider {
  return {
    name: slug,
    displayName: slug,
    slug,
    dataPolicy: { noTraining: true, zdr: true, canPublish: false },
  };
}

function snapshotModel(
  slug: string,
  endpoint: Partial<NonNullable<OpenRouterModel['endpoint']>> = {}
): OpenRouterModel {
  return {
    slug,
    name: slug,
    author: slug.split('/')[0] ?? '',
    description: '',
    context_length: 1_000_000,
    input_modalities: ['text'],
    output_modalities: ['text'],
    group: 'Claude',
    updated_at: '2026-09-01T00:00:00.000Z',
    endpoint: {
      provider_display_name: 'Provider',
      is_free: false,
      pricing: { prompt: '0.000003', completion: '0.000015' },
      ...endpoint,
    },
  };
}

function catalogModel(
  id: string,
  name: string,
  pricing: OpenRouterCatalogModel['pricing'] = { prompt: '-1', completion: '-1' }
): OpenRouterCatalogModel {
  return {
    id,
    name,
    created: 1_790_000_000,
    description: `${name} description`,
    architecture: {
      input_modalities: ['text', 'image'],
      output_modalities: ['text'],
      tokenizer: 'Router',
    },
    top_provider: { is_moderated: false },
    pricing,
    context_length: 2_000_000,
  };
}

function storedModel(id: string, aliasTarget?: string): GatewayModelWithEndpoints {
  return {
    id,
    name: id,
    endpoints: [],
    ...(aliasTarget && { alias_target: { slug: aliasTarget } }),
  };
}

describe('injectVirtualModels', () => {
  test('keeps a free alias on the virtual provider when only the paid endpoint is listed', () => {
    const alias = `${SONNET_LATEST}:free`;
    const providerModelData = [{ provider: provider('paid'), models: [snapshotModel(SONNET)] }];
    injectVirtualModels({
      providerModelData,
      catalogModels: [catalogModel(alias, 'Latest (free)', { prompt: '0', completion: '0' })],
      storedModels: { [alias]: storedModel(alias, `${SONNET}:free`) },
      unavailableModelIds: new Set(),
    });
    expect(providerModelData[0]?.models).toHaveLength(1);
    expect(providerModelData[1]).toMatchObject({
      provider: VIRTUAL_PROVIDER,
      models: [{ slug: SONNET_LATEST, endpoint: { variant: 'free', is_free: true } }],
    });
  });

  test.each(['free', 'tee'])(
    'copies the exact :%s endpoint even alongside a standard alias',
    variant => {
      const alias = `${SONNET_LATEST}:${variant}`;
      const endpoint = {
        variant,
        is_free: variant === 'free',
        pricing: { prompt: '0', completion: '0' },
      };
      const standard = [snapshotModel(SONNET)];
      const both = [snapshotModel(SONNET), snapshotModel(SONNET, endpoint)];
      const variantOnly = [snapshotModel(SONNET, endpoint)];
      injectVirtualModels({
        providerModelData: [
          { provider: provider('standard'), models: standard },
          { provider: provider('both'), models: both },
          { provider: provider('variant'), models: variantOnly },
        ],
        catalogModels: [catalogModel(SONNET_LATEST, 'Latest'), catalogModel(alias, 'Variant')],
        storedModels: {
          [SONNET_LATEST]: storedModel(SONNET_LATEST, SONNET),
          [alias]: storedModel(alias, `${SONNET}:${variant}`),
        },
        unavailableModelIds: new Set(),
      });
      expect(standard.map(m => m.name)).toEqual([SONNET, 'Latest']);
      expect(both.map(m => m.name)).toEqual([SONNET, SONNET, 'Latest', 'Variant']);
      expect(variantOnly.at(-1)).toMatchObject({ slug: SONNET_LATEST, name: 'Variant', endpoint });
      expect(both.at(-1)?.endpoint).not.toBe(both[1]?.endpoint);
    }
  );

  test('lists a latest alias under every provider that serves its standard target', () => {
    const providerModelData = [
      { provider: provider('anthropic'), models: [snapshotModel(SONNET)] },
      {
        provider: provider('amazon-bedrock'),
        models: [
          snapshotModel(SONNET, { pricing: { prompt: '0.0000033', completion: '0.0000165' } }),
        ],
      },
      {
        provider: provider('free-host'),
        models: [snapshotModel(SONNET, { variant: 'free', is_free: true })],
      },
      { provider: provider('openai'), models: [snapshotModel('openai/gpt-6-sol')] },
    ];

    injectVirtualModels({
      providerModelData,
      catalogModels: [catalogModel(SONNET_LATEST, 'Anthropic: Claude Sonnet Latest')],
      storedModels: { [SONNET_LATEST]: storedModel(SONNET_LATEST, SONNET) },
      unavailableModelIds: new Set(),
    });

    const index = buildModelIdToProviderSlugsIndex({
      providers: providerModelData.map(({ provider, models }) => ({ ...provider, models })),
      total_providers: providerModelData.length,
      total_models: 0,
      generated_at: '',
    });
    expect([...(index.get(SONNET_LATEST) ?? [])]).toEqual(['anthropic', 'amazon-bedrock']);
    expect(providerModelData.some(({ provider }) => provider.slug === VIRTUAL_PROVIDER.slug)).toBe(
      false
    );
    const bedrockAlias = providerModelData[1]?.models.find(model => model.slug === SONNET_LATEST);
    expect(bedrockAlias).toMatchObject({
      name: 'Anthropic: Claude Sonnet Latest',
      description: 'Anthropic: Claude Sonnet Latest description',
      endpoint: { pricing: { prompt: '0.0000033', completion: '0.0000165' } },
    });
  });

  test.each([
    ['typesafe/jev-router', 'TypeSafe: Jev Router', 'typesafe'],
    ['nvidia/switchyard', 'NVIDIA: Switchyard', 'nvidia'],
  ])('lists providerless router %s under the virtual provider', (id, name, author) => {
    const providerModelData = [{ provider: provider(author), models: [snapshotModel(SONNET)] }];

    injectVirtualModels({
      providerModelData,
      catalogModels: [
        catalogModel(id, name),
        catalogModel('openrouter/free', 'Free Models Router', { prompt: '0', completion: '0' }),
      ],
      storedModels: {},
      unavailableModelIds: new Set(),
    });

    const virtual = providerModelData.find(
      ({ provider }) => provider.slug === VIRTUAL_PROVIDER.slug
    );
    expect(virtual?.models).toEqual([
      {
        slug: id,
        name,
        author,
        description: `${name} description`,
        context_length: 2_000_000,
        input_modalities: ['text', 'image'],
        output_modalities: ['text'],
        group: 'Router',
        updated_at: new Date(1_790_000_000_000).toISOString(),
        endpoint: {
          provider_display_name: 'Virtual',
          openrouter_required: true,
          is_free: false,
          pricing: { prompt: '-1', completion: '-1' },
        },
      },
      expect.objectContaining({
        slug: 'openrouter/free',
        endpoint: {
          provider_display_name: 'Virtual',
          openrouter_required: true,
          is_free: true,
          pricing: { prompt: '0', completion: '0' },
          data_policy: { noTraining: false, zdr: false },
        },
      }),
    ]);
  });

  test('falls back to the virtual provider when no provider serves the alias target', () => {
    const providerModelData = [
      { provider: provider('anthropic'), models: [snapshotModel('anthropic/claude-haiku-4.5')] },
    ];

    injectVirtualModels({
      providerModelData,
      catalogModels: [catalogModel(SONNET_LATEST, 'Anthropic: Claude Sonnet Latest')],
      storedModels: { [SONNET_LATEST]: storedModel(SONNET_LATEST, SONNET) },
      unavailableModelIds: new Set(),
    });

    expect(providerModelData.map(({ provider }) => provider.slug)).toEqual([
      'anthropic',
      VIRTUAL_PROVIDER.slug,
    ]);
    expect(providerModelData[1]?.models.map(model => model.slug)).toEqual([SONNET_LATEST]);
  });

  test('lists aliases missing from the text catalog under the providers of their target', () => {
    const jev = 'typesafe/jev-1.16';
    const jevLatest = '~typesafe/jev-latest';
    const imageLatest = '~vendor/image-latest';
    const jevModel = {
      ...snapshotModel(jev),
      description: 'Jev description',
      output_modalities: ['decisions'],
    };
    const params = {
      catalogModels: [catalogModel(SONNET_LATEST, 'Latest')],
      storedModels: {
        [jev]: storedModel(jev),
        [jevLatest]: { ...storedModel(jevLatest, jev), name: 'TypeSafe: Jev Latest' },
        [imageLatest]: storedModel(imageLatest, 'vendor/image-2'),
        [SONNET_LATEST]: storedModel(SONNET_LATEST, SONNET),
      },
    };
    const providerModelData = [
      { provider: provider('typesafe'), models: [jevModel] },
      { provider: provider('anthropic'), models: [snapshotModel(SONNET)] },
    ];
    injectVirtualModels({ ...params, providerModelData, unavailableModelIds: new Set() });

    expect(providerModelData).toHaveLength(2);
    expect(providerModelData[0]?.models).toEqual([
      jevModel,
      {
        ...jevModel,
        slug: jevLatest,
        name: 'TypeSafe: Jev Latest',
        endpoint: { ...jevModel.endpoint, variant: null },
      },
    ]);
    expect(providerModelData[1]?.models.map(model => model.slug)).toEqual([SONNET, SONNET_LATEST]);

    const unavailable = [{ provider: provider('typesafe'), models: [jevModel] }];
    injectVirtualModels({
      ...params,
      catalogModels: [],
      providerModelData: unavailable,
      unavailableModelIds: new Set([jevLatest]),
    });
    expect(unavailable[0]?.models).toEqual([jevModel]);
  });

  test('only treats `~` ids as aliases of their target', () => {
    const router = 'openrouter/sonnet-router';
    const providerModelData = [
      { provider: provider('anthropic'), models: [snapshotModel(SONNET)] },
    ];

    injectVirtualModels({
      providerModelData,
      catalogModels: [catalogModel(router, 'Sonnet Router')],
      storedModels: { [router]: storedModel(router, SONNET) },
      unavailableModelIds: new Set(),
    });

    expect(providerModelData[0]?.models.map(model => model.slug)).toEqual([SONNET]);
    expect(providerModelData[1]).toMatchObject({
      provider: VIRTUAL_PROVIDER,
      models: [expect.objectContaining({ slug: router })],
    });
  });

  test('lists Vercel routers without requiring OpenRouter', () => {
    const providerModelData = [{ provider: provider('openai'), models: [snapshotModel(SONNET)] }];

    injectVirtualModels({
      providerModelData,
      catalogModels: [],
      storedModels: {},
      unavailableModelIds: new Set(['vercel/blocked']),
      vercelRouters: [
        { model: catalogModel('vercel/auto', 'Vercel Auto'), inferenceRegions: ['us', 'eu'] },
        { model: catalogModel('vercel/blocked', 'Blocked'), inferenceRegions: [] },
      ],
    });

    expect(providerModelData[1]).toMatchObject({ provider: VIRTUAL_PROVIDER });
    expect(providerModelData[1]?.models.map(({ slug, endpoint }) => ({ slug, endpoint }))).toEqual([
      {
        slug: 'vercel/auto',
        endpoint: {
          provider_display_name: 'Virtual',
          is_free: false,
          pricing: { prompt: '-1', completion: '-1' },
          vercel_inference_regions: ['us', 'eu'],
        },
      },
    ]);
  });

  test('skips unavailable models', () => {
    const providerModelData = [{ provider: provider('typesafe'), models: [snapshotModel(SONNET)] }];

    injectVirtualModels({
      providerModelData,
      catalogModels: [catalogModel('typesafe/jev-router', 'TypeSafe: Jev Router')],
      storedModels: {},
      unavailableModelIds: new Set(['typesafe/jev-router']),
    });

    expect(providerModelData).toEqual([
      { provider: provider('typesafe'), models: [snapshotModel(SONNET)] },
    ]);
  });

  test('keeps models that providers already list and skips batch variants', () => {
    const providerModelData = [
      { provider: provider('anthropic'), models: [snapshotModel(SONNET)] },
    ];

    injectVirtualModels({
      providerModelData,
      catalogModels: [
        catalogModel(SONNET, 'Anthropic: Claude Sonnet 5'),
        catalogModel(`${SONNET}:free`, 'Anthropic: Claude Sonnet 5 (free)'),
        catalogModel('openai/gpt-6-sol:batch', 'OpenAI: GPT-6 Sol (batch)'),
      ],
      storedModels: {},
      unavailableModelIds: new Set(),
    });

    expect(providerModelData).toEqual([
      { provider: provider('anthropic'), models: [snapshotModel(SONNET)] },
    ]);
  });
});
