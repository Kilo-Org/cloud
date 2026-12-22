import { describe, expect, test } from '@jest/globals';
import type * as DirectByok from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type { GatewayModelMap } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import type {
  NormalizedProvider,
  OpenRouterModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import { injectDirectByokProviders } from '@/lib/providers/openrouter/inject-direct-byok-providers';

async function defaultListCatalogModels(providerId: string) {
  switch (providerId) {
    case 'opencode-go':
    case 'synthetic':
      return [
        {
          catalogModelId: 'moonshotai/kimi-k2.6',
          model: {
            pricing: [
              {
                start_context_length: 0,
                input: 0.5,
                output: 2.5,
                cache_read: 0.1,
              },
            ],
          },
        },
        { catalogModelId: 'example/not-in-snapshot', model: {} },
        { catalogModelId: 'z-ai/glm-5.2', model: {} },
      ];
    case 'orcarouter':
      throw new Error('models.dev unavailable');
    default:
      return [];
  }
}

const mockListCatalogModels = jest.fn(defaultListCatalogModels);

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  ...jest.requireActual<typeof DirectByok>(
    '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
  ),
  listDirectByokCatalogModels: (providerId: string) => mockListCatalogModels(providerId),
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

function snapshotModel(slug: string, name: string): OpenRouterModel {
  return {
    slug,
    name,
    author: 'author',
    description: 'description',
    context_length: 1000,
    input_modalities: ['text'],
    output_modalities: ['text'],
    group: 'group',
    updated_at: '2026-10-01',
    endpoint: {
      provider_display_name: 'Upstream',
      variant: 'standard',
      is_free: false,
      pricing: { prompt: '0.000001', completion: '0.000002' },
      data_policy: { training: true },
    },
  };
}

function countedSnapshotModel(
  slug: string,
  name: string,
  onSlugAccess: () => void
): OpenRouterModel {
  const model = snapshotModel(slug, name);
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

function snapshotProvider(slug: string, models: OpenRouterModel[]): NormalizedProvider {
  return {
    name: slug,
    displayName: slug,
    slug,
    dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
    models,
  };
}

const providers = [
  snapshotProvider('moonshotai', [snapshotModel('moonshotai/kimi-k2.6', 'Kimi K2.6')]),
  snapshotProvider('z-ai', [snapshotModel('z-ai/glm-5.2', 'GLM 5.2')]),
  snapshotProvider('edenai', [snapshotModel('moonshotai/kimi-k2.6', 'Kimi K2.6')]),
];

const storedModels: GatewayModelMap = {
  'moonshotai/kimi-k2.6': { id: 'moonshotai/kimi-k2.6', name: 'Kimi K2.6', endpoints: [] },
};

describe('injectDirectByokProviders', () => {
  test('appends listed providers as BYOK only with the snapshot models they serve', async () => {
    const result = await injectDirectByokProviders(providers, storedModels);
    const synthetic = result.find(provider => provider.slug === 'synthetic');

    expect(result.slice(0, providers.length)).toEqual(providers);
    expect(synthetic).toMatchObject({ displayName: 'Synthetic', byokOnly: true });
    expect(synthetic?.dataPolicy.termsOfServiceURL).toMatch(/^https:\/\//);
    expect(synthetic?.models.map(model => model.slug)).toEqual([
      'z-ai/glm-5.2',
      'moonshotai/kimi-k2.6',
    ]);
    expect(synthetic?.models[0]?.endpoint).toEqual({
      provider_display_name: 'Synthetic',
      variant: null,
      is_free: false,
      pricing: { prompt: '0', completion: '0' },
      data_policy: null,
    });
    expect(synthetic?.models[1]?.endpoint?.pricing).toEqual({
      prompt: '0.000000500000',
      completion: '0.000002500000',
    });
    const go = result.find(provider => provider.slug === 'opencode-go');
    expect(go?.models[1]?.endpoint).toMatchObject({
      is_free: false,
      pricing: { prompt: '0', completion: '0' },
    });
    expect(result[0].models[0].endpoint?.pricing).toEqual({
      prompt: '0.000001',
      completion: '0.000002',
    });
  });

  test('leaves out listings the snapshot already has, without catalog models, or that fail', async () => {
    const slugs = (await injectDirectByokProviders(providers, storedModels)).map(
      provider => provider.slug
    );

    expect(slugs.filter(slug => slug === 'edenai')).toHaveLength(1);
    expect(slugs).not.toContain('orcarouter');
    expect(slugs).not.toContain('neuralwatt');
    expect(slugs).not.toContain('zai-coding');
  });

  test('does not list a variant alias for a key serving only the standard model', async () => {
    const base = '~z-ai/glm-latest';
    const alias = `${base}:tee`;
    const variant = snapshotModel(base, 'GLM Latest TEE');
    if (!variant.endpoint) throw new Error('expected endpoint');
    variant.endpoint.variant = 'tee';
    const result = await injectDirectByokProviders(
      [...providers, snapshotProvider('tee-host', [variant])],
      {
        [alias]: {
          id: alias,
          name: variant.name,
          endpoints: [],
          alias_target: { slug: 'z-ai/glm-5.2:tee' },
        },
      }
    );
    expect(result.find(p => p.slug === 'synthetic')?.models.map(model => model.slug)).not.toContain(
      base
    );
  });

  test('lists the snapshot latest aliases of the models a listing serves like their target', async () => {
    const aliasedProviders = [
      ...providers,
      snapshotProvider('moonshotai', [snapshotModel('~moonshotai/kimi-latest', 'Kimi Latest')]),
      snapshotProvider('z-ai', [snapshotModel('~z-ai/glm-latest', 'GLM Latest')]),
    ];
    const aliasedStoredModels: GatewayModelMap = {
      ...storedModels,
      '~moonshotai/kimi-latest': {
        id: '~moonshotai/kimi-latest',
        name: 'Kimi Latest',
        endpoints: [],
        alias_target: { slug: 'moonshotai/kimi-k2.6' },
      },
      '~z-ai/glm-latest': {
        id: '~z-ai/glm-latest',
        name: 'GLM Latest',
        endpoints: [],
        alias_target: { slug: 'z-ai/glm-6' },
      },
      '~example/not-in-snapshot-latest': {
        id: '~example/not-in-snapshot-latest',
        name: 'Not in snapshot',
        endpoints: [],
        alias_target: { slug: 'moonshotai/kimi-k2.6' },
      },
    };

    const synthetic = (await injectDirectByokProviders(aliasedProviders, aliasedStoredModels)).find(
      provider => provider.slug === 'synthetic'
    );
    const alias = synthetic?.models.find(model => model.slug === '~moonshotai/kimi-latest');
    const target = synthetic?.models.find(model => model.slug === 'moonshotai/kimi-k2.6');

    expect(synthetic?.models.map(model => model.slug)).toEqual([
      'z-ai/glm-5.2',
      'moonshotai/kimi-k2.6',
      '~moonshotai/kimi-latest',
    ]);
    expect(alias).toEqual({ ...target, slug: '~moonshotai/kimi-latest', name: 'Kimi Latest' });
  });

  test('prefers exact variant matches over earlier normalized matches and keeps model order', async () => {
    const precedenceProviders = [
      snapshotProvider('first', [snapshotModel('vendor/model:free', 'Free variant')]),
      snapshotProvider('second', [snapshotModel('vendor/model', 'Standard model')]),
      snapshotProvider('third', [
        snapshotModel('vendor/other:first', 'Other first'),
        snapshotModel('vendor/other:second', 'Other second'),
      ]),
    ];
    mockListCatalogModels.mockImplementation(async () => [
      { catalogModelId: 'vendor/model', model: {} },
      { catalogModelId: 'vendor/other:unlisted', model: {} },
    ]);
    try {
      const synthetic = (await injectDirectByokProviders(precedenceProviders, {})).find(
        provider => provider.slug === 'synthetic'
      );
      const models = synthetic?.models ?? [];

      expect(models.find(model => model.slug === 'vendor/model')?.name).toBe('Standard model');
      expect(models.find(model => model.slug === 'vendor/other:first')?.name).toBe('Other first');
      expect(models.find(model => model.slug === 'vendor/other:second')).toBeUndefined();
    } finally {
      mockListCatalogModels.mockImplementation(defaultListCatalogModels);
    }
  });

  test('resolves ~ aliases only by exact snapshot id, never by normalized slug', async () => {
    const target = snapshotModel('z-ai/glm-5.2', 'GLM 5.2');
    const approximateAlias = snapshotModel('~z-ai/glm-latest:tee', 'GLM Approximate');
    const exactAlias = snapshotModel('~moonshotai/kimi-latest', 'Kimi Latest');
    const aliasProviders = [
      snapshotProvider('z-ai', [target, approximateAlias]),
      snapshotProvider('moonshotai', [
        snapshotModel('moonshotai/kimi-k2.6', 'Kimi K2.6'),
        exactAlias,
      ]),
    ];
    const aliasStoredModels: GatewayModelMap = {
      '~z-ai/glm-latest': {
        id: '~z-ai/glm-latest',
        name: 'GLM Latest',
        endpoints: [],
        alias_target: { slug: 'z-ai/glm-5.2' },
      },
      '~moonshotai/kimi-latest': {
        id: '~moonshotai/kimi-latest',
        name: 'Kimi Latest',
        endpoints: [],
        alias_target: { slug: 'moonshotai/kimi-k2.6' },
      },
    };
    mockListCatalogModels.mockImplementation(async () => [
      { catalogModelId: 'z-ai/glm-5.2', model: {} },
      { catalogModelId: 'moonshotai/kimi-k2.6', model: {} },
    ]);
    try {
      const synthetic = (await injectDirectByokProviders(aliasProviders, aliasStoredModels)).find(
        provider => provider.slug === 'synthetic'
      );
      const slugs = synthetic?.models.map(model => model.slug) ?? [];

      expect(slugs).toContain('~moonshotai/kimi-latest');
      expect(slugs).not.toContain('~z-ai/glm-latest');
    } finally {
      mockListCatalogModels.mockImplementation(defaultListCatalogModels);
    }
  });

  test('scales linearly with snapshot and catalog model counts', async () => {
    async function countModelAccesses(size: number) {
      let accesses = 0;
      const onSlugAccess = () => {
        accesses += 1;
      };
      const sizedProviders = Array.from({ length: size }, (_, index) =>
        snapshotProvider(`provider-${index}`, [
          countedSnapshotModel(`vendor-${index}/model`, `Model ${index}`, onSlugAccess),
        ])
      );
      const catalog = Array.from({ length: size }, (_, index) => ({
        catalogModelId: `vendor-${index}/model`,
        model: {},
      }));

      mockListCatalogModels.mockImplementation(async () => catalog);
      try {
        await injectDirectByokProviders(sizedProviders, {});
      } finally {
        mockListCatalogModels.mockImplementation(defaultListCatalogModels);
      }
      return accesses;
    }

    const small = await countModelAccesses(20);
    const large = await countModelAccesses(40);

    expect(small).toBeGreaterThan(0);
    expect(large / small).toBeLessThan(3);
  });
});
