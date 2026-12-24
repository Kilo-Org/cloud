import { beforeAll, describe, expect, it } from '@jest/globals';
import { ai_gateway_config } from '@kilocode/db/schema';
import type { GatewayModelWithEndpoints } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import {
  isPartnerCustomLlm,
  type PartnerCustomLlm,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { partnerCustomLlmDefinition } from '@kilocode/web-shared/tests/helpers/custom-llm.helper';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import type {
  NormalizedOpenRouterResponse,
  OpenRouterModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import {
  buildDataCollectionRequiredModelIds,
  buildModelIdToProviderSlugsIndex,
  buildModelNonTrainingProviderSlugsIndex,
  createModelsByProviderIndexLoader,
  getEndpointProviderSlugs,
  narrowProviderSlugsToVariant,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { getSnapshotModelVariantId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';

const MODEL = 'nvidia/nemotron-3.5-lightning';
const FREE_MODEL = `${MODEL}:free`;
const OVERRIDDEN_MODEL = 'anthropic/claude-sonnet-4-6';
const OVERRIDDEN_VERCEL_MODEL = 'anthropic/claude-sonnet-4.6';

beforeAll(async () => {
  await cleanupDbForTest();
  await db.insert(ai_gateway_config).values({
    vercel_model_id_overrides: {
      overrides: [
        { openrouter_model_id: OVERRIDDEN_MODEL, vercel_model_id: OVERRIDDEN_VERCEL_MODEL },
      ],
    },
  });
});

function snapshotModel(slug: string, variant: string | null): OpenRouterModel {
  return {
    slug,
    name: slug,
    author: 'nvidia',
    description: '',
    context_length: 1,
    input_modalities: ['text'],
    output_modalities: ['text'],
    group: 'other',
    updated_at: '2026-09-01T00:00:00.000Z',
    endpoint: {
      provider_display_name: 'x',
      variant,
      is_free: variant === 'free',
      pricing: { prompt: '0', completion: '0' },
    },
  };
}

function makeSnapshot(): NormalizedOpenRouterResponse {
  const providers = [
    { slug: 'deepinfra', models: [snapshotModel(MODEL, 'standard')] },
    { slug: 'coreweave', models: [snapshotModel(MODEL, 'standard')] },
    { slug: 'nvidia', models: [snapshotModel(MODEL, 'free')] },
  ].map(({ slug, models }) => ({
    name: slug,
    displayName: slug,
    slug,
    dataPolicy: { noTraining: true, zdr: true, canPublish: false },
    models,
  }));
  return {
    providers,
    total_providers: providers.length,
    total_models: providers.reduce((total, provider) => total + provider.models.length, 0),
    generated_at: '2026-09-01T00:00:00.000Z',
  };
}

function storedModel(id: string, tags: (string | undefined)[]): GatewayModelWithEndpoints {
  return {
    id,
    name: id,
    endpoints: tags.map(tag => ({ tag })),
  };
}

const storedModels: Record<string, GatewayModelWithEndpoints> = {
  [MODEL]: storedModel(MODEL, ['deepinfra/bf16', 'coreweave/bf16']),
  [FREE_MODEL]: storedModel(FREE_MODEL, ['nvidia/nvfp4']),
};

describe('getSnapshotModelVariantId', () => {
  it('suffixes non-standard variants and leaves standard entries alone', () => {
    expect(getSnapshotModelVariantId(snapshotModel(MODEL, 'free'))).toBe(FREE_MODEL);
    expect(getSnapshotModelVariantId(snapshotModel(MODEL, 'standard'))).toBe(MODEL);
    expect(getSnapshotModelVariantId(snapshotModel(MODEL, null))).toBe(MODEL);
    expect(getSnapshotModelVariantId({ ...snapshotModel(MODEL, 'free'), endpoint: null })).toBe(
      MODEL
    );
  });
});

describe('buildModelIdToProviderSlugsIndex', () => {
  it('leaves out BYOK-only providers', () => {
    const snapshot = makeSnapshot();
    snapshot.providers.push({
      name: 'Synthetic',
      displayName: 'Synthetic',
      slug: 'synthetic',
      dataPolicy: { noTraining: true, zdr: true, canPublish: false },
      byokOnly: true,
      models: [snapshotModel(MODEL, 'standard'), snapshotModel('only/byok', 'standard')],
    });

    const index = buildModelIdToProviderSlugsIndex(snapshot);

    expect(index.get(MODEL)).toEqual(new Set(['deepinfra', 'coreweave', 'nvidia']));
    expect(index.has('only/byok')).toBe(false);
  });

  it('indexes a mixed-case snapshot provider slug under its canonical slug', () => {
    const snapshot = makeSnapshot();
    snapshot.providers = [
      {
        name: 'Z-AI',
        displayName: 'Z-AI',
        slug: 'Z-AI',
        dataPolicy: { noTraining: true, zdr: true, canPublish: false },
        models: [snapshotModel('z-ai/glm-6', 'standard')],
      },
    ];

    const index = buildModelIdToProviderSlugsIndex(snapshot);

    expect(index.get('z-ai/glm-6')).toEqual(new Set(['z-ai']));
    expect(index.get('z-ai/glm-6')?.has('Z-AI')).toBe(false);
  });
});

describe('buildDataCollectionRequiredModelIds', () => {
  function provider(slug: string, training: boolean, models: OpenRouterModel[]) {
    return {
      name: slug,
      displayName: slug,
      slug,
      dataPolicy: { noTraining: !training, zdr: false, canPublish: false },
      models,
    };
  }

  function withTraining(model: OpenRouterModel, training: boolean): OpenRouterModel {
    return model.endpoint
      ? { ...model, endpoint: { ...model.endpoint, data_policy: { noTraining: !training } } }
      : model;
  }

  it('includes only model variants that train on every provider', () => {
    const snapshot = makeSnapshot();
    snapshot.providers = [
      provider('meta', false, [
        withTraining(snapshotModel('meta/muse-spark-1.3-contributor', 'standard'), true),
        withTraining(snapshotModel('meta/muse-spark-1.3', 'standard'), false),
        withTraining(snapshotModel('mixed/model', 'standard'), true),
      ]),
      provider('other', true, [
        snapshotModel('mixed/model', 'standard'),
        snapshotModel(MODEL, 'free'),
      ]),
      provider('private', false, [withTraining(snapshotModel('mixed/model', 'standard'), false)]),
    ];

    expect(buildDataCollectionRequiredModelIds(snapshot)).toEqual(
      new Set(['meta/muse-spark-1.3-contributor', FREE_MODEL])
    );
  });

  it('ignores BYOK-only providers, which Kilo never routes to', () => {
    const snapshot = makeSnapshot();
    snapshot.providers = [
      provider('trains', true, [snapshotModel('mixed/model', 'standard')]),
      {
        ...provider('synthetic', false, [snapshotModel('mixed/model', 'standard')]),
        byokOnly: true,
      },
    ];

    expect(buildDataCollectionRequiredModelIds(snapshot)).toEqual(new Set(['mixed/model']));
  });

  it('keys standard and free variants separately', () => {
    const snapshot = makeSnapshot();
    snapshot.providers = [
      provider('paid', false, [snapshotModel(MODEL, 'standard')]),
      provider('free', false, [withTraining(snapshotModel(MODEL, 'free'), true)]),
    ];

    expect(buildDataCollectionRequiredModelIds(snapshot)).toEqual(new Set([FREE_MODEL]));
  });
});

describe('buildModelNonTrainingProviderSlugsIndex', () => {
  it('tracks non-training provider slugs per model variant and skips byokOnly providers', () => {
    const snapshot = makeSnapshot();
    snapshot.providers = [
      {
        name: 'Novita',
        displayName: 'Novita',
        slug: 'Novita',
        dataPolicy: { noTraining: false, zdr: false, canPublish: false },
        models: [
          snapshotModel('vendor/mixed', 'standard'),
          snapshotModel('vendor/all-train', 'standard'),
        ],
      },
      {
        name: 'DeepInfra',
        displayName: 'DeepInfra',
        slug: 'DeepInfra',
        dataPolicy: { noTraining: true, zdr: false, canPublish: false },
        models: [snapshotModel('vendor/mixed', 'standard')],
      },
      {
        name: 'Fireworks',
        displayName: 'Fireworks',
        slug: 'fireworks',
        dataPolicy: { noTraining: true, zdr: true, canPublish: false },
        models: [snapshotModel('vendor/zdr-ok', 'standard')],
      },
      {
        name: 'Synthetic',
        displayName: 'Synthetic',
        slug: 'synthetic',
        dataPolicy: { noTraining: true, zdr: true, canPublish: false },
        byokOnly: true,
        models: [snapshotModel('vendor/all-train', 'standard')],
      },
    ];

    const index = buildModelNonTrainingProviderSlugsIndex(snapshot);

    expect(index.get('vendor/mixed')).toEqual(new Set(['deepinfra']));
    expect(index.get('vendor/zdr-ok')).toEqual(new Set(['fireworks']));
    expect(index.get('vendor/all-train')).toEqual(new Set());
  });
});

describe('getEndpointProviderSlugs', () => {
  it('maps endpoint tags to provider slugs and ignores untagged endpoints', () => {
    expect(
      getEndpointProviderSlugs(storedModel(MODEL, ['DeepInfra/fp8', 'deepinfra/bf16', undefined]))
    ).toEqual(new Set(['deepinfra']));
  });
});

describe('narrowProviderSlugsToVariant', () => {
  const collapsed = new Set(['deepinfra', 'coreweave', 'nvidia']);

  it('keeps only the snapshot providers that serve the variant', () => {
    expect(narrowProviderSlugsToVariant(collapsed, storedModels[FREE_MODEL])).toEqual(
      new Set(['nvidia'])
    );
    expect(narrowProviderSlugsToVariant(collapsed, storedModels[MODEL])).toEqual(
      new Set(['deepinfra', 'coreweave'])
    );
  });

  it('falls back to the collapsed providers without usable endpoint metadata', () => {
    expect(narrowProviderSlugsToVariant(collapsed, undefined)).toBe(collapsed);
    expect(narrowProviderSlugsToVariant(collapsed, storedModel(MODEL, [undefined]))).toBe(
      collapsed
    );
    expect(narrowProviderSlugsToVariant(collapsed, storedModel(MODEL, ['unknown-provider']))).toBe(
      collapsed
    );
  });
});

describe('createModelsByProviderIndexLoader', () => {
  function loader(
    models: Record<string, GatewayModelWithEndpoints> = storedModels,
    vercelModels: Record<string, GatewayModelWithEndpoints> = {},
    snapshot = makeSnapshot()
  ) {
    return createModelsByProviderIndexLoader({
      fetchSnapshot: async () => snapshot,
      fetchOpenRouterModels: async () => models,
      fetchVercelModels: async () => vercelModels,
      ttlMs: 60_000,
      nowMs: () => 0,
    });
  }

  it('indexes the snapshot by collapsed model id', () => {
    expect(buildModelIdToProviderSlugsIndex(makeSnapshot()).get(MODEL)).toEqual(
      new Set(['deepinfra', 'coreweave', 'nvidia'])
    );
  });

  it('retries a failed snapshot read instead of caching an empty data-collection set', async () => {
    const snapshot = makeSnapshot();
    snapshot.providers = snapshot.providers.map(provider =>
      provider.slug === 'nvidia'
        ? { ...provider, dataPolicy: { ...provider.dataPolicy, noTraining: false } }
        : provider
    );
    let calls = 0;
    const { getDataCollectionRequiredModelIds } = createModelsByProviderIndexLoader({
      fetchSnapshot: async () => {
        calls += 1;
        if (calls === 1) throw new Error('database unavailable');
        return snapshot;
      },
      fetchOpenRouterModels: async () => storedModels,
      fetchVercelModels: async () => ({}),
      ttlMs: 60_000,
      nowMs: () => 0,
    });

    await expect(getDataCollectionRequiredModelIds()).resolves.toEqual(new Set());
    await expect(getDataCollectionRequiredModelIds()).resolves.toEqual(new Set([FREE_MODEL]));
    await getDataCollectionRequiredModelIds();
    expect(calls).toBe(2);
  });

  it('reuses one empty data-collection set while snapshot reads keep failing', async () => {
    let calls = 0;
    const { getDataCollectionRequiredModelIds } = createModelsByProviderIndexLoader({
      fetchSnapshot: async () => {
        calls += 1;
        throw new Error('database unavailable');
      },
      fetchOpenRouterModels: async () => storedModels,
      fetchVercelModels: async () => ({}),
      ttlMs: 60_000,
      nowMs: () => 0,
    });

    const first = await getDataCollectionRequiredModelIds();
    const second = await getDataCollectionRequiredModelIds();

    expect(first).toEqual(new Set());
    expect(second).toBe(first);
    expect(calls).toBe(2);
  });

  it('resolves variant-specific providers for suffixed ids', async () => {
    const { getProviderSlugsForModel } = loader();

    await expect(getProviderSlugsForModel(FREE_MODEL)).resolves.toEqual(new Set(['nvidia']));
    await expect(getProviderSlugsForModel(MODEL)).resolves.toEqual(
      new Set(['deepinfra', 'coreweave'])
    );
  });

  it('uses the pinned variant endpoints for aliases without their own tags', async () => {
    const alias = '~vendor/latest';
    const free = `${alias}:free`;
    const snapshot = makeSnapshot();
    for (const provider of snapshot.providers) {
      provider.models.push(snapshotModel(alias, provider.slug === 'nvidia' ? 'free' : 'standard'));
    }
    const { getProviderSlugsForModel } = createModelsByProviderIndexLoader({
      fetchSnapshot: async () => snapshot,
      fetchOpenRouterModels: async () => ({
        ...storedModels,
        [alias]: { ...storedModel(alias, []), alias_target: { slug: MODEL } },
        [free]: { ...storedModel(free, []), alias_target: { slug: FREE_MODEL } },
      }),
      fetchVercelModels: async () => ({}),
      ttlMs: 60_000,
      nowMs: () => 0,
    });
    await expect(getProviderSlugsForModel(free)).resolves.toEqual(new Set(['nvidia']));
    await expect(getProviderSlugsForModel(alias)).resolves.toEqual(
      new Set(['deepinfra', 'coreweave'])
    );
  });

  it('keeps a listed partner that no gateway endpoint names, only for the model it serves', async () => {
    const alias = '~vendor/latest';
    const snapshot = makeSnapshot();
    snapshot.providers[0].models.push(snapshotModel(alias, 'standard'));
    snapshot.providers.push({
      ...snapshot.providers[0],
      slug: 'acme',
      models: [snapshotModel(MODEL, 'standard'), snapshotModel(alias, 'standard')],
    });
    const partner = {
      public_id: MODEL,
      encrypted_api_key: null,
      definition: partnerCustomLlmDefinition('acme'),
    };
    if (!isPartnerCustomLlm(partner)) throw new Error('Expected a partner');
    const lookup = (partners: ReadonlyMap<string, PartnerCustomLlm>) =>
      createModelsByProviderIndexLoader({
        fetchSnapshot: async () => snapshot,
        fetchOpenRouterModels: async () => ({
          ...storedModels,
          [alias]: { ...storedModel(alias, []), alias_target: { slug: MODEL } },
        }),
        fetchVercelModels: async () => ({}),
        fetchPartners: async () => partners,
        ttlMs: 60_000,
        nowMs: () => 0,
      }).getProviderSlugsForModels([MODEL, alias, FREE_MODEL]);

    await expect(lookup(new Map([[MODEL, partner]]))).resolves.toEqual(
      new Map([
        [MODEL, new Set(['deepinfra', 'coreweave', 'acme'])],
        [alias, new Set(['deepinfra', 'acme'])],
        [FREE_MODEL, new Set(['nvidia'])],
      ])
    );
    const withoutPartners = await lookup(new Map());
    expect(withoutPartners.get(MODEL)).toEqual(new Set(['deepinfra', 'coreweave']));
    expect(withoutPartners.get(alias)).toEqual(new Set(['deepinfra']));
  });

  it('keeps the collapsed providers when no endpoint metadata is stored', async () => {
    const { getProviderSlugsForModel } = loader({});

    await expect(getProviderSlugsForModel(FREE_MODEL)).resolves.toEqual(
      new Set(['deepinfra', 'coreweave', 'nvidia'])
    );
  });

  it('returns no providers for models missing from the snapshot', async () => {
    const { getProviderSlugsForModel } = loader();

    await expect(getProviderSlugsForModel('unknown/model')).resolves.toEqual(new Set());
    await expect(getProviderSlugsForModel('unknown/model:free')).resolves.toEqual(new Set());
  });

  it('resolves a whole catalog with one metadata read per source', async () => {
    let openRouterReads = 0;
    let vercelReads = 0;
    const { getProviderSlugsForModels } = createModelsByProviderIndexLoader({
      fetchSnapshot: async () => makeSnapshot(),
      fetchOpenRouterModels: async () => {
        openRouterReads += 1;
        return storedModels;
      },
      fetchVercelModels: async () => {
        vercelReads += 1;
        return {};
      },
      ttlMs: 60_000,
      nowMs: () => 0,
    });

    await expect(
      getProviderSlugsForModels([MODEL, FREE_MODEL, 'unknown/model', MODEL])
    ).resolves.toEqual(
      new Map([
        [MODEL, new Set(['deepinfra', 'coreweave'])],
        [FREE_MODEL, new Set(['nvidia'])],
        ['unknown/model', new Set()],
      ])
    );
    expect({ openRouterReads, vercelReads }).toEqual({ openRouterReads: 1, vercelReads: 1 });
  });

  it.each(['provider_name', 'tag'] as const)(
    'retains Vercel-only Bedrock and Alibaba endpoints identified by %s',
    async providerField => {
      const modelId = 'moonshotai/kimi-k3';
      const snapshot = makeSnapshot();
      snapshot.providers = ['novita', 'amazon-bedrock', 'alibaba', 'deepinfra'].map(slug => ({
        name: slug,
        displayName: slug,
        slug,
        dataPolicy: { noTraining: true, zdr: true, canPublish: false },
        models: [snapshotModel(modelId, 'standard')],
      }));
      const { getProviderSlugsForModel } = loader(
        { [modelId]: storedModel(modelId, ['novita/bf16']) },
        {
          [modelId]: {
            id: modelId,
            name: modelId,
            endpoints: ['bedrock', 'alibaba', 'fireworks'].map(provider => ({
              [providerField]: provider,
            })),
          },
        },
        snapshot
      );

      await expect(getProviderSlugsForModel(modelId)).resolves.toEqual(
        new Set(['novita', 'amazon-bedrock', 'alibaba'])
      );
    }
  );

  it('does not retain paid Vercel providers for a free variant', async () => {
    const { getProviderSlugsForModel } = loader(storedModels, {
      [MODEL]: { ...storedModel(MODEL, []), endpoints: [{ provider_name: 'deepinfra' }] },
    });

    await expect(getProviderSlugsForModel(FREE_MODEL)).resolves.toEqual(new Set(['nvidia']));
  });

  it('fetches model-id overrides once per batch and applies them to alias targets', async () => {
    const alias = '~anthropic/latest';
    const snapshot = makeSnapshot();
    snapshot.providers = ['anthropic', 'google-vertex', 'novita'].map(slug => ({
      name: slug,
      displayName: slug,
      slug,
      dataPolicy: { noTraining: true, zdr: true, canPublish: false },
      models: [snapshotModel(alias, 'standard'), snapshotModel(OVERRIDDEN_MODEL, 'standard')],
    }));
    let overrideReads = 0;
    const { getProviderSlugsForModels } = createModelsByProviderIndexLoader({
      fetchSnapshot: async () => snapshot,
      fetchOpenRouterModels: async () => ({
        ...storedModels,
        [alias]: { ...storedModel(alias, []), alias_target: { slug: OVERRIDDEN_MODEL } },
        [OVERRIDDEN_MODEL]: storedModel(OVERRIDDEN_MODEL, ['anthropic']),
      }),
      fetchVercelModels: async () => ({
        [OVERRIDDEN_VERCEL_MODEL]: {
          ...storedModel(OVERRIDDEN_VERCEL_MODEL, []),
          endpoints: [{ provider_name: 'vertexAnthropic' }],
        },
      }),
      fetchVercelModelIdOverrides: async () => {
        overrideReads += 1;
        return new Map([[OVERRIDDEN_MODEL, OVERRIDDEN_VERCEL_MODEL]]);
      },
      ttlMs: 60_000,
      nowMs: () => 0,
    });

    await expect(getProviderSlugsForModels([alias, alias, OVERRIDDEN_MODEL])).resolves.toEqual(
      new Map([
        [alias, new Set(['anthropic', 'google-vertex'])],
        [OVERRIDDEN_MODEL, new Set(['anthropic', 'google-vertex'])],
      ])
    );
    expect(overrideReads).toBe(1);
  });

  it('maps model and provider IDs when retaining Vercel endpoints', async () => {
    const modelId = OVERRIDDEN_MODEL;
    const vercelModelId = OVERRIDDEN_VERCEL_MODEL;
    const snapshot = makeSnapshot();
    snapshot.providers = ['anthropic', 'google-vertex'].map(slug => ({
      name: slug,
      displayName: slug,
      slug,
      dataPolicy: { noTraining: true, zdr: true, canPublish: false },
      models: [snapshotModel(modelId, 'standard')],
    }));
    const { getProviderSlugsForModel } = loader(
      { [modelId]: storedModel(modelId, ['anthropic']) },
      {
        [vercelModelId]: {
          ...storedModel(vercelModelId, []),
          endpoints: [{ provider_name: 'vertexAnthropic' }],
        },
      },
      snapshot
    );

    await expect(getProviderSlugsForModel(modelId)).resolves.toEqual(
      new Set(['anthropic', 'google-vertex'])
    );
  });
});
