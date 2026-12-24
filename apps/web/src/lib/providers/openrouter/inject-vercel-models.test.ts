import { describe, expect, test } from '@jest/globals';
import {
  findVercelOnlySnapshotModels,
  injectVercelModels,
  type ProviderModelData,
} from '@/lib/providers/openrouter/inject-vercel-models';
import {
  modelHasZdr,
  modelHasNoTraining,
  withSnapshotDataPolicy,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/model-data-policy';
import { buildDataCollectionRequiredModelIds } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import type {
  NormalizedOpenRouterResponse,
  OpenRouterModel,
  OpenRouterProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import type { Endpoint } from '@kilocode/db/schema-types';
import type { GatewayModelWithEndpoints } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { VERCEL_LOGO_BASE } from '@/lib/providers/vercel-logo-url';

const MODEL_SLUG = 'nvidia/nemotron-3-super-120b-a12b';

/** Normalizes the providers the way `syncProviders` stores them. */
function toSnapshot(data: ProviderModelData): NormalizedOpenRouterResponse {
  const providers = data.map(({ provider, models, trainingPolicySource }) => ({
    ...provider,
    models: models.map(model =>
      withSnapshotDataPolicy(model, provider.dataPolicy, trainingPolicySource)
    ),
  }));
  return {
    providers,
    total_providers: providers.length,
    total_models: providers.reduce((total, { models }) => total + models.length, 0),
    generated_at: '2026-11-02T00:00:00.000Z',
  };
}

/** Injects `vercelModels` into a snapshot of an OpenRouter catalog with `openRouterModels`. */
async function inject({
  openRouterModels = [],
  ...params
}: Omit<Parameters<typeof injectVercelModels>[0], 'vercelOnlyModels'> & {
  openRouterModels?: { id: string; name: string }[];
}) {
  await injectVercelModels({
    ...params,
    vercelOnlyModels: findVercelOnlySnapshotModels({
      catalogModels: openRouterModels,
      storedModels: Object.fromEntries(
        openRouterModels.map(model => [model.id, { ...model, endpoints: [] }])
      ),
      vercelModels: params.vercelModels,
      vercelModelIdOverrides: params.vercelModelIdOverrides,
    }),
  });
}

/** Injects Vercel endpoints of snapshot models; the fixtures have no Vercel-only models. */
async function injectSnapshotModels(
  vercelModels: Record<string, GatewayModelWithEndpoints>,
  providerModelData: ProviderModelData,
  vercelModelIdOverrides: ReadonlyMap<string, string> = new Map()
) {
  await inject({
    vercelModels,
    openRouterModels: providerModelData.flatMap(({ models }) =>
      models.map(({ slug, name }) => ({ id: slug, name }))
    ),
    providerModelData,
    vercelModelIdOverrides,
    updatedAt: '2026-11-02T00:00:00.000Z',
  });
}

function provider(
  slug: string,
  displayName: string,
  dataPolicy: OpenRouterProvider['dataPolicy']
): OpenRouterProvider {
  return {
    name: displayName,
    displayName,
    slug,
    dataPolicy,
  };
}

function nvidiaModel(): OpenRouterModel {
  return {
    slug: MODEL_SLUG,
    name: 'NVIDIA: Nemotron 3 Super',
    author: 'nvidia',
    description: '',
    context_length: 256_000,
    input_modalities: ['text'],
    output_modalities: ['text'],
    group: 'Nemotron',
    updated_at: '2026-08-09T00:00:00.000Z',
    endpoint: {
      provider_display_name: 'NVIDIA',
      is_free: true,
      pricing: { prompt: '0', completion: '0' },
      data_policy: { noTraining: false, zdr: false },
    },
  };
}

function countedSlugModel(slug: string, onSlugAccess: () => void): OpenRouterModel {
  const model = { ...nvidiaModel(), slug };
  Object.defineProperty(model, 'slug', {
    enumerable: true,
    configurable: true,
    get() {
      onSlugAccess();
      return slug;
    },
  });
  return model;
}

describe('injectVercelModels under OpenRouter providers', () => {
  test('matches a Vercel free override without treating the standard variant as shared', async () => {
    const standard = nvidiaModel();
    const free = nvidiaModel();
    if (!free.endpoint) throw new Error('Expected a provider endpoint');
    free.endpoint.variant = 'free';
    const vercelId = `${MODEL_SLUG}-free`;
    await injectSnapshotModels(
      { [vercelId]: { id: vercelId, name: free.name, endpoints: [{ provider_name: 'nvidia' }] } },
      [
        {
          provider: provider('nvidia', 'NVIDIA', {
            noTraining: true,
            zdr: true,
            canPublish: false,
          }),
          models: [standard, free],
        },
      ],
      new Map([[`${MODEL_SLUG}:free`, vercelId]])
    );

    expect(free.endpoint.openrouter_required).toBeUndefined();
    expect(standard.endpoint?.openrouter_required).toBe(true);
  });

  test('requires OpenRouter only for the provider without a matching Vercel endpoint', async () => {
    const policy = { noTraining: true, zdr: true, canPublish: false };
    const data: ProviderModelData = [
      { provider: provider('nvidia', 'NVIDIA', policy), models: [nvidiaModel()] },
      { provider: provider('amazon-bedrock', 'Amazon Bedrock', policy), models: [nvidiaModel()] },
      { provider: provider('groq', 'Groq', policy), models: [] },
    ];
    await injectSnapshotModels(
      {
        [MODEL_SLUG]: {
          id: MODEL_SLUG,
          name: 'NVIDIA Nemotron 3 Super',
          endpoints: [{ provider_name: 'bedrock' }, { provider_name: 'groq' }],
        },
      },
      data
    );

    expect(data.map(({ models }) => models[0]?.endpoint?.openrouter_required)).toEqual([
      true,
      undefined,
      undefined,
    ]);
  });

  test('does not copy the source provider data policy onto injected offerings', async () => {
    const nvidia = nvidiaModel();
    const providerModelData = [
      {
        provider: provider('nvidia', 'NVIDIA', {
          noTraining: false,
          zdr: false,
          canPublish: false,
        }),
        models: [nvidia],
      },
      {
        provider: provider('amazon-bedrock', 'Amazon Bedrock', {
          noTraining: true,
          zdr: true,
          canPublish: false,
        }),
        models: [] as OpenRouterModel[],
      },
    ];
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      [MODEL_SLUG]: {
        id: MODEL_SLUG,
        name: 'NVIDIA Nemotron 3 Super',
        endpoints: [
          {
            provider_name: 'nvidia',
            pricing: { prompt: '0', completion: '0' },
          },
          {
            provider_name: 'bedrock',
            context_length: 256_000,
            pricing: { prompt: '0.15', completion: '0.65' },
            has_no_training: true,
            has_zdr: true,
          },
        ],
      },
    };

    await injectSnapshotModels(vercelModels, providerModelData);

    const injected = providerModelData[1]?.models[0];
    expect(injected?.slug).toBe(MODEL_SLUG);
    expect(injected?.endpoint).toEqual({
      provider_display_name: 'Amazon Bedrock',
      is_free: false,
      pricing: { prompt: '0.15', completion: '0.65' },
      data_policy: { noTraining: true, zdr: true },
    });
    expect(injected && modelHasNoTraining(injected, true)).toBe(true);
    expect(injected && modelHasZdr(injected, true)).toBe(true);
    expect(nvidia.endpoint?.data_policy).toEqual({ noTraining: false, zdr: false });
    expect(modelHasNoTraining(nvidia, false)).toBe(false);
    expect(modelHasZdr(nvidia, false)).toBe(false);
  });

  test('injects offerings for providers outside the known provider registry', async () => {
    const model = nvidiaModel();
    const providerModelData = [
      {
        provider: provider('nvidia', 'NVIDIA', {
          noTraining: false,
          zdr: false,
          canPublish: false,
        }),
        models: [model],
      },
      {
        provider: provider('future-provider', 'Future Provider', {
          noTraining: true,
          zdr: true,
          canPublish: false,
        }),
        models: [] as OpenRouterModel[],
      },
    ];
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      [MODEL_SLUG]: {
        id: MODEL_SLUG,
        name: model.name,
        endpoints: [
          { provider_name: 'nvidia' },
          { provider_name: 'future-provider', context_length: 128_000 },
        ],
      },
    };

    await injectSnapshotModels(vercelModels, providerModelData);

    expect(providerModelData[1]?.models[0]?.slug).toBe(MODEL_SLUG);
    expect(providerModelData[1]?.models[0]?.context_length).toBe(128_000);
  });

  test('looks up the Vercel model through a model ID override', async () => {
    const model = nvidiaModel();
    const providerModelData = [
      {
        provider: provider('nvidia', 'NVIDIA', {
          noTraining: false,
          zdr: false,
          canPublish: false,
        }),
        models: [model],
      },
      {
        provider: provider('future-provider', 'Future Provider', {
          noTraining: true,
          zdr: true,
          canPublish: false,
        }),
        models: [] as OpenRouterModel[],
      },
    ];
    const vercelModelId = 'nvidia/nemotron-3-super';
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      [vercelModelId]: {
        id: vercelModelId,
        name: model.name,
        endpoints: [{ provider_name: 'nvidia' }, { provider_name: 'future-provider' }],
      },
    };

    await injectSnapshotModels(vercelModels, providerModelData);
    expect(providerModelData[1]?.models).toEqual([]);

    await injectSnapshotModels(
      vercelModels,
      providerModelData,
      new Map([[MODEL_SLUG, vercelModelId]])
    );
    expect(providerModelData[1]?.models[0]?.slug).toBe(MODEL_SLUG);
  });

  test('keeps variants sharing a slug and merges repeated endpoints of one provider', async () => {
    const policy = { noTraining: true, zdr: true, canPublish: false };
    const standard = nvidiaModel();
    const free = nvidiaModel();
    if (!standard.endpoint || !free.endpoint) throw new Error('Expected provider endpoints');
    standard.endpoint.variant = 'standard';
    standard.endpoint.is_free = false;
    standard.endpoint.data_policy = { noTraining: true, zdr: true };
    free.endpoint.variant = 'free';
    free.endpoint.data_policy = { noTraining: true, zdr: true };
    const data: ProviderModelData = [
      { provider: provider('nvidia', 'NVIDIA', policy), models: [standard, free] },
    ];

    await injectSnapshotModels(
      {
        [MODEL_SLUG]: {
          id: MODEL_SLUG,
          name: standard.name,
          endpoints: [
            {
              provider_name: 'nvidia',
              has_no_training: true,
              has_zdr: true,
              inference_regions: [{ geo_region: 'eu' }],
            },
            {
              provider_name: 'nvidia',
              has_no_training: false,
              has_zdr: false,
              inference_regions: [{ geo_region: 'us' }],
            },
          ],
        },
      },
      data
    );

    expect(data[0]?.models).toEqual([standard, free]);
    expect(standard.endpoint?.data_policy).toEqual({ noTraining: false, zdr: false });
    expect(free.endpoint?.data_policy).toEqual({ noTraining: true, zdr: true });
    expect(standard.endpoint?.vercel_inference_regions).toEqual(['us', 'eu']);
  });

  test('scales linearly with provider models and repeated endpoints', async () => {
    async function countSlugAccesses(size: number) {
      let accesses = 0;
      const onSlugAccess = () => {
        accesses += 1;
      };
      const models = Array.from({ length: size }, (_, index) =>
        countedSlugModel(index === size - 1 ? MODEL_SLUG : `nvidia/filler-${index}`, onSlugAccess)
      );
      const data: ProviderModelData = [
        {
          provider: provider('nvidia', 'NVIDIA', {
            noTraining: true,
            zdr: true,
            canPublish: false,
          }),
          models,
        },
      ];
      const endpoints: Endpoint[] = Array.from({ length: size }, () => ({
        provider_name: 'nvidia',
      }));

      await injectSnapshotModels(
        { [MODEL_SLUG]: { id: MODEL_SLUG, name: 'NVIDIA Nemotron 3 Super', endpoints } },
        data
      );
      return accesses;
    }

    const small = await countSlugAccesses(24);
    const large = await countSlugAccesses(48);

    expect(small).toBeGreaterThan(0);
    expect(large / small).toBeLessThan(3);
  });
});

describe('injectVercelModels with providers only Vercel lists', () => {
  function nvidiaProviderModelData() {
    return [
      {
        provider: provider('nvidia', 'NVIDIA', {
          noTraining: false,
          zdr: false,
          canPublish: false,
        }),
        models: [nvidiaModel()],
      },
      {
        provider: provider('amazon-bedrock', 'Amazon Bedrock', {
          noTraining: true,
          zdr: true,
          canPublish: false,
        }),
        models: [] as OpenRouterModel[],
      },
    ];
  }

  test('uses synced logos only for Vercel-only providers and keeps initials on a miss', async () => {
    const providers: ProviderModelData = nvidiaProviderModelData();
    const logo = `${VERCEL_LOGO_BASE}different-name.png?v=42`;
    await inject({
      vercelModels: {
        [MODEL_SLUG]: {
          id: MODEL_SLUG,
          name: 'NVIDIA Nemotron',
          endpoints: ['nvidia', 'runinfra', 'boundless'].map(provider_name => ({ provider_name })),
        },
      },
      openRouterModels: [{ id: MODEL_SLUG, name: 'NVIDIA: Nemotron 3 Super' }],
      providerModelData: providers,
      vercelModelIdOverrides: new Map(),
      vercelProviderLogos: new Map([
        ['runinfra', logo],
        ['nvidia', logo],
      ]),
      updatedAt: '2026-11-02T00:00:00.000Z',
    });
    const icons = new Map(providers.map(({ provider }) => [provider.slug, provider.icon?.url]));
    expect(icons.get('runinfra')).toBe(logo);
    expect(icons.get('boundless')).toBe('https://placehold.co/100?text=BO&font=roboto');
    expect(icons.get('nvidia')).toBeUndefined();
  });

  test('adds providers that only serve snapshot models through Vercel', async () => {
    const providerModelData = nvidiaProviderModelData();
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      [MODEL_SLUG]: {
        id: MODEL_SLUG,
        name: 'NVIDIA Nemotron 3 Super',
        endpoints: [
          { provider_name: 'nvidia', has_zdr: false, has_no_training: false },
          { provider_name: 'bedrock', has_zdr: true, has_no_training: true },
          {
            provider_name: 'runinfra',
            context_length: 128_000,
            pricing: { prompt: '0.0000001', completion: '0.0000004' },
            has_zdr: true,
            has_no_training: true,
          },
        ],
      },
    };

    await injectSnapshotModels(vercelModels, providerModelData);

    expect(providerModelData.map(({ provider }) => provider.slug)).toEqual([
      'nvidia',
      'amazon-bedrock',
      'runinfra',
    ]);
    const runinfra = providerModelData[2];
    expect(runinfra?.provider).toEqual({
      name: 'RunInfra',
      displayName: 'RunInfra',
      slug: 'runinfra',
      dataPolicy: {
        noTraining: true,
        zdr: true,
        canPublish: false,
        termsOfServiceURL: 'https://runinfra.ai/terms-of-service',
        privacyPolicyURL: 'https://runinfra.ai/privacy-policy',
      },
      icon: { url: 'https://placehold.co/100?text=RU&font=roboto', className: 'rounded-sm' },
    });
    expect(runinfra?.models).toHaveLength(1);
    expect(runinfra?.models[0]?.slug).toBe(MODEL_SLUG);
    expect(runinfra?.models[0]?.context_length).toBe(128_000);
    expect(runinfra?.models[0]?.endpoint).toEqual({
      provider_display_name: 'RunInfra',
      is_free: false,
      pricing: { prompt: '0.0000001', completion: '0.0000004' },
      data_policy: { noTraining: true, zdr: true },
    });
  });

  test.each([
    ['meituan', 'Meituan LongCat'],
    ['deepinfra', 'DeepInfra'],
    ['future-provider', 'Future Provider'],
    ['future_provider', 'Future Provider'],
    ['future--__provider', 'Future Provider'],
  ])('beautifies the synthesized provider %s', async (providerId, displayName) => {
    const providerModelData = nvidiaProviderModelData();
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      [MODEL_SLUG]: {
        id: MODEL_SLUG,
        name: 'NVIDIA Nemotron 3 Super',
        endpoints: [{ provider_name: providerId }],
      },
    };

    await injectSnapshotModels(vercelModels, providerModelData);

    const synthesized = providerModelData.find(({ provider }) => provider.slug === providerId);
    expect(synthesized?.provider).toMatchObject({
      name: displayName,
      displayName,
      slug: providerId,
    });
    expect(synthesized?.models[0]?.endpoint?.provider_display_name).toBe(displayName);
  });

  test('derives a display name without policy links for unknown providers', async () => {
    const providerModelData = nvidiaProviderModelData();
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      [MODEL_SLUG]: {
        id: MODEL_SLUG,
        name: 'NVIDIA Nemotron 3 Super',
        endpoints: [{ provider_name: 'nvidia' }, { provider_name: 'future-provider' }],
      },
    };

    await injectSnapshotModels(vercelModels, providerModelData);

    const futureProvider = providerModelData.find(
      ({ provider }) => provider.slug === 'future-provider'
    )?.provider;
    expect(futureProvider?.displayName).toBe('Future Provider');
    expect(futureProvider?.dataPolicy).toEqual({
      noTraining: false,
      zdr: false,
      canPublish: false,
    });
  });

  test('treats missing Vercel data policy guarantees as training and retaining prompts', async () => {
    const providerModelData = nvidiaProviderModelData();
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      [MODEL_SLUG]: {
        id: MODEL_SLUG,
        name: 'NVIDIA Nemotron 3 Super',
        endpoints: [
          { provider_name: 'nvidia' },
          { provider_name: 'boundless', has_zdr: true, has_no_training: false },
        ],
      },
    };

    await injectSnapshotModels(vercelModels, providerModelData);

    const boundless = providerModelData.find(({ provider }) => provider.slug === 'boundless');
    expect(boundless?.provider.dataPolicy).toEqual({
      noTraining: false,
      zdr: true,
      canPublish: false,
      termsOfServiceURL: 'https://boundless.network/terms-of-service',
      privacyPolicyURL: 'https://boundless.network/privacy-policy',
    });
    expect(boundless?.models[0]?.endpoint?.data_policy).toEqual({
      noTraining: false,
      zdr: true,
    });
  });

  test('does not add providers already known under an OpenRouter slug', async () => {
    const providerModelData = nvidiaProviderModelData();
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      [MODEL_SLUG]: {
        id: MODEL_SLUG,
        name: 'NVIDIA Nemotron 3 Super',
        endpoints: [{ provider_name: 'nvidia' }, { provider_name: 'bedrock' }],
      },
    };

    await injectSnapshotModels(vercelModels, providerModelData);

    expect(providerModelData.map(({ provider }) => provider.slug)).toEqual([
      'nvidia',
      'amazon-bedrock',
    ]);
  });

  test('ignores Vercel models that are not in the snapshot', async () => {
    const providerModelData = nvidiaProviderModelData();
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      'vendor/vercel-only-model': {
        id: 'vendor/vercel-only-model',
        name: 'Vercel Only Model',
        endpoints: [{ provider_name: 'boundless' }],
      },
    };

    await injectSnapshotModels(vercelModels, providerModelData);

    expect(providerModelData).toHaveLength(2);
  });

  test('skips provider ids that routing would lowercase', async () => {
    const providerModelData = nvidiaProviderModelData();
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      [MODEL_SLUG]: {
        id: MODEL_SLUG,
        name: 'NVIDIA Nemotron 3 Super',
        endpoints: [{ provider_name: 'nvidia' }, { provider_name: 'futureProvider' }],
      },
    };

    await injectSnapshotModels(vercelModels, providerModelData);

    expect(providerModelData).toHaveLength(2);
  });
});

describe('injectVercelModels with models only Vercel serves', () => {
  /** The fields Vercel's model list describes each model with. */
  const described = {
    type: 'language',
    description: 'Qwen3.5 Flash description',
    created: 1_790_000_000,
    context_window: 1_000_000,
    modalities: { input: ['text', 'image'], output: ['text'] },
    pricing: { input: '0.0000001', output: '0.0000004' },
  } satisfies Partial<GatewayModelWithEndpoints>;
  const freeDescribed = { ...described, pricing: { input: '0', output: '0' } };

  function providerModelData() {
    return [
      {
        provider: provider('amazon-bedrock', 'Amazon Bedrock', {
          noTraining: true,
          zdr: true,
          canPublish: false,
        }),
        models: [] as OpenRouterModel[],
      },
    ];
  }

  test('lists embedding and System One models by their endpoint, and leaves routers out', async () => {
    const data = providerModelData();
    const endpoints: Endpoint[] = [
      { provider_name: 'voyage', pricing: { prompt: '0.00000018', completion: '0' } },
    ];
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      'voyage/voyage-code-3': {
        id: 'voyage/voyage-code-3',
        name: 'Voyage Code 3',
        type: 'embedding',
        modalities: { input: ['text'], output: ['text'] },
        endpoints,
      },
      'modaic/mo': { id: 'modaic/mo', name: 'Mo', type: 'evaluation', endpoints },
      'vercel/auto': {
        id: 'vercel/auto',
        name: 'Auto',
        ...described,
        kind: 'router',
        pricing: undefined,
        endpoints: [{ provider_name: 'voyage', inference_regions: [{ geo_region: 'eu' }] }],
      },
    };
    const openRouterModels = [{ id: 'mongodb/voyage-4', name: 'VoyageAI by MongoDB: voyage-4' }];
    await inject({
      vercelModels,
      openRouterModels,
      providerModelData: data,
      vercelModelIdOverrides: new Map(),
      updatedAt: '2026-11-02T00:00:00.000Z',
    });

    expect(
      data[1]?.models.map(({ slug, name, output_modalities }) => [slug, name, output_modalities])
    ).toEqual([
      ['mongodb/voyage-code-3', 'VoyageAI by MongoDB: Voyage Code 3', ['embeddings']],
      ['modaic/mo', 'Mo', ['decisions']],
    ]);
    expect(data[1]?.models[0]?.endpoint?.pricing).toEqual(endpoints[0]?.pricing);
    expect(
      findVercelOnlySnapshotModels({
        catalogModels: [],
        storedModels: {},
        vercelModels,
        vercelModelIdOverrides: new Map(),
      }).routers
    ).toEqual([
      { model: expect.objectContaining({ id: 'vercel/auto' }), inferenceRegions: ['eu'] },
    ]);
  });

  test('adds the paid Vercel model next to a card for only its free variant', async () => {
    const slug = 'perplexity/pplx-decider-v1.3';
    const free = { ...nvidiaModel(), slug };
    if (!free.endpoint) throw new Error('Expected a provider endpoint');
    free.endpoint.variant = 'free';
    const pricing = { prompt: '0.00000002', completion: '0' };
    const data: ProviderModelData = [
      {
        provider: provider('perplexity', 'Perplexity', {
          noTraining: true,
          zdr: true,
          canPublish: false,
        }),
        models: [free],
      },
    ];
    await inject({
      vercelModels: {
        [slug]: {
          id: slug,
          name: 'Decider V1.3',
          type: 'evaluation',
          endpoints: [{ provider_name: 'perplexity', pricing }],
        },
      },
      openRouterModels: [{ id: `${slug}:free`, name: 'Perplexity: Decider V1.3 (free)' }],
      providerModelData: data,
      vercelModelIdOverrides: new Map(),
      updatedAt: '2026-11-02T00:00:00.000Z',
    });

    expect(data[0]?.models).toHaveLength(2);
    expect(data[0]?.models[1]).toMatchObject({ slug, endpoint: { is_free: false, pricing } });
    expect(data[0]?.models[1]?.endpoint).not.toHaveProperty('openrouter_required');
  });

  test('lists a Vercel-only model under existing and new providers', async () => {
    const data = providerModelData();
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      'alibaba/qwen3.5-flash': {
        id: 'alibaba/qwen3.5-flash',
        name: 'Qwen3.5 Flash',
        ...described,
        endpoints: [
          {
            provider_name: 'bedrock',
            context_length: 500_000,
            pricing: { prompt: '0.0000002', completion: '0.0000008' },
            has_zdr: true,
            has_no_training: true,
          },
          { provider_name: 'alibaba' },
        ],
      },
      'alibaba/qwen3-max': {
        id: 'alibaba/qwen3-max',
        name: 'Qwen3 Max',
        ...described,
        endpoints: [{ provider_name: 'alibaba' }],
      },
    };

    await inject({
      vercelModels,
      openRouterModels: [{ id: 'qwen/qwen3-max', name: 'Qwen: Qwen3 Max' }],
      providerModelData: data,
      vercelModelIdOverrides: new Map(),
      updatedAt: '2026-11-02T00:00:00.000Z',
    });

    expect(data.map(({ provider }) => provider.slug)).toEqual(['amazon-bedrock', 'alibaba']);
    expect(data[0]?.provider.dataPolicy).toEqual({
      noTraining: true,
      zdr: true,
      canPublish: false,
    });
    expect(data[0]?.models).toEqual([
      {
        slug: 'qwen/qwen3.5-flash',
        name: 'Qwen: Qwen3.5 Flash',
        author: 'qwen',
        description: 'Qwen3.5 Flash description',
        context_length: 500_000,
        input_modalities: ['text', 'image'],
        output_modalities: ['text'],
        group: 'Other',
        updated_at: '2026-11-02T00:00:00.000Z',
        endpoint: {
          provider_display_name: 'Amazon Bedrock',
          is_free: false,
          pricing: { prompt: '0.0000002', completion: '0.0000008' },
          data_policy: { noTraining: true, zdr: true },
        },
      },
    ]);
    expect(data[1]?.provider.dataPolicy).toMatchObject({ noTraining: false, zdr: false });
    expect(data[1]?.models.map(model => [model.slug, model.endpoint?.pricing])).toEqual([
      ['qwen/qwen3.5-flash', { prompt: '0.0000001', completion: '0.0000004' }],
    ]);
  });

  test('omits a Vercel-only model named like an OpenRouter model, along with its endpoints', async () => {
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      'alibaba/qwen3-vl-instruct': {
        id: 'alibaba/qwen3-vl-instruct',
        name: 'Qwen3 VL 235B A22B Instruct',
        ...described,
        endpoints: [{ provider_name: 'bedrock' }],
      },
      'alibaba/qwen3-vl-thinking': {
        id: 'alibaba/qwen3-vl-thinking',
        name: 'Qwen3 VL 235B A22B Thinking',
        ...described,
        endpoints: [{ provider_name: 'bedrock' }],
      },
      'alibaba/qwen3-vl-flash': {
        id: 'alibaba/qwen3-vl-flash',
        name: 'qwen3 vl 235b a22b instruct',
        ...described,
        endpoints: [{ provider_name: 'bedrock' }],
      },
    };
    const data = providerModelData();

    await inject({
      vercelModels,
      openRouterModels: [
        { id: 'qwen/qwen3-vl-235b-a22b-instruct', name: 'Qwen: Qwen3 VL 235B A22B Instruct' },
      ],
      providerModelData: data,
      vercelModelIdOverrides: new Map(),
      updatedAt: '2026-11-02T00:00:00.000Z',
    });

    expect(data[0]?.models.map(model => model.slug).sort()).toEqual([
      'qwen/qwen3-vl-flash',
      'qwen/qwen3-vl-thinking',
    ]);
  });

  test("skips a Vercel-only model that Vercel's model list does not describe", async () => {
    const data = providerModelData();
    await inject({
      vercelModels: {
        'runinfra/fast-1': {
          id: 'runinfra/fast-1',
          name: 'Fast 1',
          type: 'language',
          endpoints: [{ provider_name: 'runinfra' }],
        },
      },
      providerModelData: data,
      vercelModelIdOverrides: new Map(),
      updatedAt: '2026-11-02T00:00:00.000Z',
    });

    expect(data.map(({ provider }) => provider.slug)).toEqual(['amazon-bedrock']);
  });

  test('marks a free Vercel-only model free and assumes it trains on prompts', async () => {
    const data = providerModelData();
    await inject({
      vercelModels: {
        'reflection/beam-free': {
          id: 'reflection/beam-free',
          name: 'Beam (Free)',
          ...freeDescribed,
          endpoints: [
            {
              provider_name: 'reflection',
              pricing: { prompt: '0', completion: '0' },
              has_zdr: true,
              has_no_training: true,
            },
          ],
        },
      },
      providerModelData: data,
      vercelModelIdOverrides: new Map(),
      updatedAt: '2026-11-02T00:00:00.000Z',
    });

    const reflection = data.find(({ provider }) => provider.slug === 'reflection');
    expect(reflection?.provider.dataPolicy).toMatchObject({
      noTraining: true,
      zdr: true,
    });
    expect(reflection?.models[0]?.endpoint).toEqual({
      provider_display_name: 'Reflection',
      is_free: true,
      pricing: { prompt: '0', completion: '0' },
      data_policy: { noTraining: false, zdr: false },
    });
  });

  test('keeps paid Beam eligible for no-training requests alongside Beam Contributor', async () => {
    const data: ProviderModelData = [];
    const paid = 'reflection/beam-1.0-501b-a23b';
    const contributor = 'reflection/beam-contributor';
    await inject({
      vercelModels: {
        'reflection/beam': {
          ...described,
          id: 'reflection/beam',
          name: 'Beam 1.0',
          endpoints: [{ provider_name: 'reflection', has_no_training: true, has_zdr: true }],
        },
        [contributor]: {
          ...freeDescribed,
          id: contributor,
          name: 'Beam 1.0 Contributor',
          endpoints: [{ provider_name: 'reflection', has_no_training: false, has_zdr: false }],
        },
      },
      providerModelData: data,
      vercelModelIdOverrides: new Map([[paid, 'reflection/beam']]),
      updatedAt: '2026-11-02T00:00:00.000Z',
    });

    const snapshot = toSnapshot(data);
    const reflection = snapshot.providers.find(provider => provider.slug === 'reflection');
    expect(reflection?.dataPolicy).toMatchObject({ noTraining: false, zdr: false });
    expect(reflection?.models.find(model => model.slug === paid)?.endpoint?.data_policy).toEqual({
      noTraining: true,
      zdr: true,
    });
    expect(buildDataCollectionRequiredModelIds(snapshot)).toEqual(new Set([contributor]));
  });

  test('assumes a free Vercel-only model trains on prompts under an OpenRouter provider too', async () => {
    const data = providerModelData();
    await inject({
      vercelModels: {
        'reflection/beam-free': {
          id: 'reflection/beam-free',
          name: 'Beam (Free)',
          ...freeDescribed,
          endpoints: [{ provider_name: 'bedrock', has_zdr: true, has_no_training: true }],
        },
      },
      providerModelData: data,
      vercelModelIdOverrides: new Map(),
      updatedAt: '2026-11-02T00:00:00.000Z',
    });

    expect(data.map(({ provider }) => provider.slug)).toEqual(['amazon-bedrock']);
    expect(data[0]?.models[0]?.endpoint).toEqual({
      provider_display_name: 'Amazon Bedrock',
      is_free: true,
      pricing: { prompt: '0', completion: '0' },
      data_policy: { noTraining: false, zdr: false },
    });
  });

  test('lists snapshot and Vercel-only models under one new provider', async () => {
    const data = [
      ...providerModelData(),
      {
        provider: provider('nvidia', 'NVIDIA', {
          noTraining: false,
          zdr: false,
          canPublish: false,
        }),
        models: [nvidiaModel()],
      },
    ];
    await inject({
      vercelModels: {
        [MODEL_SLUG]: {
          id: MODEL_SLUG,
          name: 'NVIDIA Nemotron 3 Super',
          endpoints: [{ provider_name: 'nvidia' }, { provider_name: 'runinfra' }],
        },
        'runinfra/fast-1': {
          id: 'runinfra/fast-1',
          name: 'Fast 1',
          ...described,
          endpoints: [{ provider_name: 'runinfra', has_zdr: true, has_no_training: true }],
        },
      },
      openRouterModels: [{ id: MODEL_SLUG, name: 'NVIDIA: Nemotron 3 Super' }],
      providerModelData: data,
      vercelModelIdOverrides: new Map(),
      updatedAt: '2026-11-02T00:00:00.000Z',
    });

    const runinfra = data.filter(({ provider }) => provider.slug === 'runinfra');
    expect(runinfra).toHaveLength(1);
    expect(runinfra[0]?.models.map(model => model.slug)).toEqual([MODEL_SLUG, 'runinfra/fast-1']);
    expect(runinfra[0]?.provider.dataPolicy).toMatchObject({
      noTraining: false,
      zdr: false,
    });
    expect(data.at(-1)?.provider.slug).toBe('runinfra');
  });
});

describe('injectVercelModels data policy of paid Vercel-only models under OpenRouter providers', () => {
  test.each([
    [true, { noTraining: true, zdr: true, safetyRetention: true }],
    [false, { noTraining: true, zdr: false }],
  ])('merges a safety-only route with Vercel has_zdr=%s', async (has_zdr, expected) => {
    const model = nvidiaModel();
    if (!model.endpoint) throw new Error('expected endpoint');
    model.endpoint.is_free = false;
    model.endpoint.data_policy = { noTraining: true, zdr: true, safetyRetention: true };
    const data = [
      {
        provider: provider('nvidia', 'NVIDIA', {
          noTraining: true,
          zdr: false,
          canPublish: false,
        }),
        models: [model],
      },
    ];
    await injectSnapshotModels(
      {
        [MODEL_SLUG]: {
          id: MODEL_SLUG,
          name: model.name,
          endpoints: [{ provider_name: 'nvidia', has_zdr, has_no_training: true }],
        },
      },
      data
    );
    expect(toSnapshot(data).providers[0]?.models[0]?.endpoint?.data_policy).toEqual(expected);
  });

  const VERCEL_ONLY_MODEL = 'tencent/hy-mt2-lite';

  /** Tencent's OpenRouter-wide policy neither trains on nor retains prompts. */
  function tencentProviderData(slug = 'tencent') {
    return {
      provider: provider(slug, 'Tencent', {
        noTraining: true,
        zdr: true,
        canPublish: false,
      }),
      models: [] as OpenRouterModel[],
    };
  }

  async function injectVercelOnlyModel(data: ProviderModelData, endpoints: Endpoint[]) {
    await inject({
      vercelModels: {
        [VERCEL_ONLY_MODEL]: {
          id: VERCEL_ONLY_MODEL,
          name: 'HY-MT2 Lite',
          type: 'language',
          context_window: 32_000,
          modalities: { input: ['text'], output: ['text'] },
          pricing: { input: '0.0000001', output: '0.0000002' },
          endpoints,
        },
      },
      providerModelData: data,
      vercelModelIdOverrides: new Map(),
      updatedAt: '2026-11-02T00:00:00.000Z',
    });
  }

  test.each([
    ['denied', { has_no_training: false, has_zdr: false }],
    ['missing', {}],
  ])(
    'requires data collection when the Vercel endpoint guarantees are %s',
    async (_label, guarantees) => {
      const data = [tencentProviderData()];
      await injectVercelOnlyModel(data, [{ provider_name: 'tencent', ...guarantees }]);

      expect(data[0]?.provider.dataPolicy).toEqual({
        noTraining: true,
        zdr: true,
        canPublish: false,
      });
      expect(data[0]?.models.map(model => [model.slug, model.endpoint])).toEqual([
        [
          VERCEL_ONLY_MODEL,
          {
            provider_display_name: 'Tencent',
            is_free: false,
            pricing: { prompt: '0.0000001', completion: '0.0000002' },
            data_policy: { noTraining: false, zdr: false },
          },
        ],
      ]);
      expect(buildDataCollectionRequiredModelIds(toSnapshot(data))).toEqual(
        new Set([VERCEL_ONLY_MODEL])
      );
    }
  );

  test('keeps a model whose Vercel endpoint guarantees no training and no retention', async () => {
    const data = [tencentProviderData()];
    await injectVercelOnlyModel(data, [
      { provider_name: 'tencent', has_no_training: true, has_zdr: true },
    ]);

    expect(data[0]?.models[0]?.endpoint?.data_policy).toEqual({
      noTraining: true,
      zdr: true,
    });
    expect(buildDataCollectionRequiredModelIds(toSnapshot(data))).toEqual(new Set());
  });

  test("does not let endpoint guarantees override the provider's own data policy", async () => {
    const tencent = tencentProviderData();
    tencent.provider.dataPolicy.noTraining = false;
    const data = [tencent];
    await injectVercelOnlyModel(data, [
      { provider_name: 'tencent', has_no_training: true, has_zdr: true },
    ]);

    expect(data[0]?.models[0]?.endpoint?.data_policy).toEqual({
      noTraining: false,
      zdr: true,
    });
    expect(buildDataCollectionRequiredModelIds(toSnapshot(data))).toEqual(
      new Set([VERCEL_ONLY_MODEL])
    );
  });

  test.each([
    ['guaranteed endpoint first', [true, false]],
    ['guaranteed endpoint last', [false, true]],
  ])(
    'takes the worst guarantees of every endpoint the provider serves, %s',
    async (_label, guaranteed) => {
      const data = [tencentProviderData()];
      await injectVercelOnlyModel(
        data,
        guaranteed.map(isGuaranteed => ({
          provider_name: 'tencent',
          has_no_training: isGuaranteed,
          has_zdr: isGuaranteed,
        }))
      );

      expect(data[0]?.models).toHaveLength(1);
      expect(data[0]?.models[0]?.endpoint?.data_policy).toEqual({
        noTraining: false,
        zdr: false,
      });
    }
  );

  test('uses Vercel-only retention under every alias regardless of OpenRouter defaults', async () => {
    const data = [
      {
        provider: provider('amazon-bedrock', 'Amazon Bedrock', {
          noTraining: true,
          zdr: true,
          canPublish: false,
        }),
        models: [] as OpenRouterModel[],
      },
      {
        provider: provider('bedrock', 'Bedrock', {
          noTraining: true,
          zdr: false,
          canPublish: false,
        }),
        models: [] as OpenRouterModel[],
      },
    ];
    await injectVercelOnlyModel(data, [
      { provider_name: 'bedrock', has_no_training: true, has_zdr: true },
    ]);

    expect(
      toSnapshot(data).providers.map(({ models }) => models[0]?.endpoint?.data_policy)
    ).toEqual([
      { noTraining: true, zdr: true },
      { noTraining: true, zdr: true },
    ]);
    expect(buildDataCollectionRequiredModelIds(toSnapshot(data))).toEqual(new Set());
  });

  test('applies Vercel endpoint guarantees when injecting a snapshot model under another OpenRouter provider', async () => {
    const data = [tencentProviderData()];
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      [MODEL_SLUG]: {
        id: MODEL_SLUG,
        name: 'NVIDIA Nemotron 3 Super',
        endpoints: [
          { provider_name: 'nvidia' },
          { provider_name: 'tencent', has_no_training: false, has_zdr: false },
        ],
      },
    };
    await injectSnapshotModels(vercelModels, [
      ...data,
      {
        provider: provider('nvidia', 'NVIDIA', {
          noTraining: false,
          zdr: false,
          canPublish: false,
        }),
        models: [nvidiaModel()],
      },
    ]);

    expect(data[0]?.models[0]?.slug).toBe(MODEL_SLUG);
    expect(data[0]?.models[0]?.endpoint?.data_policy).toEqual({
      noTraining: false,
      zdr: false,
    });
  });

  test.each([
    ['guaranteed endpoint first', [true, false]],
    ['guaranteed endpoint last', [false, true]],
  ])(
    'takes the worst guarantees across multiple Vercel endpoints when injecting a snapshot model, %s',
    async (_label, guaranteed) => {
      const data = [tencentProviderData()];
      const vercelModels: Record<string, GatewayModelWithEndpoints> = {
        [MODEL_SLUG]: {
          id: MODEL_SLUG,
          name: 'NVIDIA Nemotron 3 Super',
          endpoints: [
            { provider_name: 'nvidia' },
            ...guaranteed.map(isGuaranteed => ({
              provider_name: 'tencent',
              has_no_training: isGuaranteed,
              has_zdr: isGuaranteed,
            })),
          ],
        },
      };
      await injectSnapshotModels(vercelModels, [
        ...data,
        {
          provider: provider('nvidia', 'NVIDIA', {
            noTraining: false,
            zdr: false,
            canPublish: false,
          }),
          models: [nvidiaModel()],
        },
      ]);

      expect(data[0]?.models).toHaveLength(1);
      expect(data[0]?.models[0]?.endpoint?.data_policy).toEqual({
        noTraining: false,
        zdr: false,
      });
    }
  );

  test('merges worst-of Vercel endpoint data policy onto an existing OpenRouter standard-variant listing', async () => {
    const minimaxModel: OpenRouterModel = {
      ...nvidiaModel(),
      slug: 'minimax/minimax-m4',
      name: 'MiniMax: MiniMax M4',
      author: 'minimax',
      endpoint: {
        provider_display_name: 'MiniMax',
        is_free: false,
        variant: 'standard',
        pricing: { prompt: '0.0000008', completion: '0.0000031' },
        data_policy: { noTraining: true, zdr: false },
      },
    };
    const freeVariant: OpenRouterModel = {
      ...minimaxModel,
      endpoint: {
        provider_display_name: 'MiniMax',
        is_free: false,
        variant: 'nitro',
        pricing: { prompt: '0.0000008', completion: '0.0000031' },
        data_policy: { noTraining: true, zdr: true },
      },
    };
    const data = [
      {
        provider: provider('minimax', 'MiniMax', {
          noTraining: true,
          zdr: false,
          canPublish: false,
        }),
        models: [minimaxModel, freeVariant],
      },
    ];
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      'minimax/minimax-m4': {
        id: 'minimax/minimax-m4',
        name: 'MiniMax M4',
        endpoints: [{ provider_name: 'minimax', has_no_training: false }],
      },
    };

    await injectSnapshotModels(vercelModels, data);

    expect(minimaxModel.endpoint?.data_policy).toEqual({
      noTraining: false,
      zdr: false,
    });
    // Non-standard variants keep their own policy since Vercel serves the standard variant.
    expect(minimaxModel.endpoint?.openrouter_required).toBeUndefined();
    expect(freeVariant.endpoint?.openrouter_required).toBe(true);
    expect(freeVariant.endpoint?.data_policy).toEqual({
      noTraining: true,
      zdr: true,
    });
    expect(buildDataCollectionRequiredModelIds(toSnapshot([data[0]]))).toEqual(
      new Set(['minimax/minimax-m4'])
    );
  });

  test('preserves non-training status when both OpenRouter and Vercel guarantee no training', async () => {
    const listedModel: OpenRouterModel = {
      ...nvidiaModel(),
      slug: 'minimax/minimax-m4',
      name: 'MiniMax: MiniMax M4',
      author: 'minimax',
      endpoint: {
        provider_display_name: 'MiniMax',
        is_free: false,
        pricing: { prompt: '0.0000008', completion: '0.0000031' },
        data_policy: { noTraining: true, zdr: false },
      },
    };
    const data = [
      {
        provider: provider('minimax', 'MiniMax', {
          noTraining: true,
          zdr: false,
          canPublish: false,
        }),
        models: [listedModel],
      },
    ];
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      'minimax/minimax-m4': {
        id: 'minimax/minimax-m4',
        name: 'MiniMax M4',
        endpoints: [{ provider_name: 'minimax', has_no_training: true, has_zdr: true }],
      },
    };

    await injectSnapshotModels(vercelModels, data);

    expect(listedModel.endpoint?.data_policy).toEqual({
      noTraining: true,
      zdr: false,
    });
    expect(buildDataCollectionRequiredModelIds(toSnapshot(data))).toEqual(new Set());
  });
});

describe('injectVercelModels inference regions', () => {
  const policy = { noTraining: true, zdr: true, canPublish: false };

  test('prefers Vercel headquarters by mapped provider without using regions as datacenters', async () => {
    const data: ProviderModelData = [
      {
        provider: {
          ...provider('google-vertex', 'Vertex', policy),
          headquarters: 'SG',
          datacenters: ['SG'],
        },
        models: [nvidiaModel()],
      },
      {
        provider: { ...provider('nvidia', 'NVIDIA', policy), headquarters: 'CA' },
        models: [nvidiaModel()],
      },
    ];
    await injectSnapshotModels(
      {
        [MODEL_SLUG]: {
          id: MODEL_SLUG,
          name: 'Model',
          endpoints: [
            {
              provider_name: 'vertex',
              inference_regions: [{ geo_region: 'us' }],
            },
            {
              provider_name: 'vertexAnthropic',
              headquarters_country: 'US',
              inference_regions: [{ geo_region: 'eu' }],
            },
            {
              provider_name: 'baseten',
              headquarters_country: 'CN',
              inference_regions: [{ geo_region: 'eu' }, { geo_region: 'jp' }],
            },
          ],
        },
      },
      data
    );

    expect(data.map(({ provider }) => provider)).toMatchObject([
      {
        slug: 'google-vertex',
        headquarters: 'US',
        datacenters: ['SG'],
      },
      { slug: 'nvidia', headquarters: 'CA' },
      { slug: 'baseten', headquarters: 'CN' },
    ]);
    expect(data[2].provider.datacenters).toBeUndefined();
  });

  function regions(...geoRegions: string[]): Endpoint['inference_regions'] {
    return geoRegions.map(geo_region => ({ geo_region }));
  }

  test('transcription requires OpenRouter even when Vercel lists the same provider', async () => {
    const model = nvidiaModel();
    model.slug = 'nvidia/transcribe';
    model.input_modalities = ['audio'];
    model.output_modalities = ['transcription'];
    const data: ProviderModelData = [
      { provider: provider('nvidia', 'NVIDIA', policy), models: [model] },
    ];
    await injectSnapshotModels(
      {
        [model.slug]: {
          id: model.slug,
          name: model.name,
          endpoints: [
            { provider_name: 'nvidia', inference_regions: regions('eu') },
            { provider_name: 'baseten' },
          ],
        },
      },
      data
    );

    expect(model.endpoint?.openrouter_required).toBe(true);
    expect(model.endpoint?.vercel_inference_regions).toBeUndefined();
    expect(data).toHaveLength(1);
  });

  test('records the known regions of each provider listing in a fixed order', async () => {
    const providerModelData = [
      { provider: provider('nvidia', 'NVIDIA', policy), models: [nvidiaModel()] },
      {
        provider: provider('amazon-bedrock', 'Amazon Bedrock', policy),
        models: [] as OpenRouterModel[],
      },
      { provider: provider('google-vertex', 'Google Vertex', policy), models: [] },
    ];
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      [MODEL_SLUG]: {
        id: MODEL_SLUG,
        name: 'NVIDIA Nemotron 3 Super',
        endpoints: [
          { provider_name: 'nvidia' },
          {
            provider_name: 'bedrock',
            inference_regions: [...(regions('jp', 'xx', 'us', 'us') ?? []), {}],
          },
          { provider_name: 'vertex', inference_regions: regions('eu') },
          { provider_name: 'vertexAnthropic', inference_regions: regions('us') },
        ],
      },
    };

    await injectSnapshotModels(vercelModels, providerModelData);

    expect(
      providerModelData.map(({ provider, models }) => [
        provider.slug,
        models[0]?.endpoint?.vercel_inference_regions,
      ])
    ).toEqual([
      ['nvidia', undefined],
      ['amazon-bedrock', ['us', 'jp']],
      ['google-vertex', ['us', 'eu']],
    ]);
  });

  test('records regions on listings OpenRouter already has and on providers only Vercel lists', async () => {
    const providerModelData: ProviderModelData = [
      { provider: provider('nvidia', 'NVIDIA', policy), models: [nvidiaModel()] },
    ];
    const vercelModels: Record<string, GatewayModelWithEndpoints> = {
      [MODEL_SLUG]: {
        id: MODEL_SLUG,
        name: 'NVIDIA Nemotron 3 Super',
        endpoints: [
          { provider_name: 'nvidia', inference_regions: regions('eu') },
          { provider_name: 'baseten', inference_regions: regions('au') },
        ],
      },
    };

    await injectSnapshotModels(vercelModels, providerModelData);

    expect(
      providerModelData.map(({ provider, models }) => [
        provider.slug,
        models[0]?.endpoint?.vercel_inference_regions,
      ])
    ).toEqual([
      ['nvidia', ['eu']],
      ['baseten', ['au']],
    ]);
  });
});

describe('injectVercelModels pricing of models OpenRouter already lists', () => {
  function pricedListing(endpoint: Partial<NonNullable<OpenRouterModel['endpoint']>>) {
    return {
      ...nvidiaModel(),
      endpoint: {
        provider_display_name: 'Amazon Bedrock',
        is_free: false,
        pricing: { prompt: '0.000001', completion: '0.000004' },
        data_policy: { noTraining: true, zdr: true },
        ...endpoint,
      },
    } satisfies OpenRouterModel;
  }

  async function injectBedrockPricing(
    listing: OpenRouterModel,
    vercelPricing: NonNullable<Endpoint['pricing']>
  ) {
    const providerModelData = [
      {
        provider: provider('amazon-bedrock', 'Amazon Bedrock', {
          noTraining: true,
          zdr: true,
          canPublish: false,
        }),
        models: [listing],
      },
    ];
    await injectSnapshotModels(
      {
        [MODEL_SLUG]: {
          id: MODEL_SLUG,
          name: listing.name,
          endpoints: [{ provider_name: 'bedrock', pricing: vercelPricing }],
        },
      },
      providerModelData
    );
    expect(providerModelData[0]?.models).toHaveLength(1);
    return providerModelData[0]?.models[0]?.endpoint;
  }

  test('raises the listing to the Vercel price when Vercel charges more', async () => {
    const endpoint = await injectBedrockPricing(pricedListing({}), {
      prompt: '0.000002',
      completion: '0.000003',
    });

    expect(endpoint?.pricing).toEqual({ prompt: '0.000002', completion: '0.000004' });
  });

  test('compares against the undiscounted OpenRouter price', async () => {
    const endpoint = await injectBedrockPricing(
      pricedListing({ pricing: { prompt: '0.000001', completion: '0.000002', discount: 0.5 } }),
      { prompt: '0.0000015', completion: '0.000003' }
    );

    expect(endpoint?.pricing?.prompt).toBe('0.000002000000');
    expect(endpoint?.pricing?.completion).toBe('0.000004000000');
    expect(endpoint?.pricing).not.toHaveProperty('discount');
  });

  test('keeps undiscounted image prices when merging the Vercel price', async () => {
    const rate = { kind: 'unit', sku_label: 'Image Output', unitLabel: '/image' };
    const endpoint = await injectBedrockPricing(
      pricedListing({
        pricing: {
          prompt: '0',
          completion: '0',
          discount: 0.5,
          display_pricing: [{ ...rate, displayMultiplier: 1, price: '0.02' }],
        },
      }),
      { prompt: '0', completion: '0' }
    );

    expect(endpoint?.pricing.display_pricing).toEqual([
      { ...rate, displayMultiplier: 1, price: '0.040000000000' },
    ]);
  });

  test('leaves the listing when Vercel charges less', async () => {
    const endpoint = await injectBedrockPricing(pricedListing({}), {
      prompt: '0.0000005',
      completion: '0.000001',
    });

    expect(endpoint?.pricing).toEqual({ prompt: '0.000001', completion: '0.000004' });
  });

  test('leaves a free listing free', async () => {
    const endpoint = await injectBedrockPricing(
      pricedListing({ is_free: true, pricing: { prompt: '0', completion: '0' } }),
      { prompt: '0.000002', completion: '0.000003' }
    );

    expect(endpoint?.pricing).toEqual({ prompt: '0', completion: '0' });
  });

  test('leaves a free variant listing at its own price', async () => {
    const endpoint = await injectBedrockPricing(
      pricedListing({ variant: 'free', pricing: { prompt: '0', completion: '0' } }),
      { prompt: '0.000002', completion: '0.000003' }
    );

    expect(endpoint?.pricing).toEqual({ prompt: '0', completion: '0' });
  });
});
