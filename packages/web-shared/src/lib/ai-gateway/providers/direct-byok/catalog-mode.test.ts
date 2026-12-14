import { beforeEach, describe, expect, test } from '@jest/globals';
import type * as DirectByokTypes from './types';
import type * as AutoModel from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { AUTO_SMALL_TARGET_MODELS } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import type { EnabledByokProvider } from '@kilocode/web-shared/lib/ai-gateway/byok';
import { getEnabledByokProviders } from '@kilocode/web-shared/lib/ai-gateway/byok';
import {
  getOpenRouterModelsMetadataFromDatabase,
  isValidOpenRouterModelId,
  resolveOpenRouterModelAlias,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  createDirectByokReferenceResolver,
  findDirectByokProvider,
  getDirectByokCatalogModelId,
  listCatalogModelsOfProvider,
  offersCatalogMode,
  findDirectByokCatalogModels,
  getDirectByokCatalogModelIds,
  getDirectByokCatalogServing,
  getDirectByokModelsForUser,
  supportsCatalogMode,
  type DirectByokPolicyTarget,
} from './index';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ readDb: {} }));
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  getEnabledByokProviders: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  isValidOpenRouterModelId: jest.fn(),
  resolveOpenRouterModelAlias: jest.fn(),
  getOpenRouterModelsMetadataFromDatabase: jest.fn(),
  getVercelLanguageModelIdsFromDatabase: jest.fn(async () => new Set(['vendor/other'])),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel', () => ({
  isValidVercelModelId: async () => false,
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/model-settings', () => ({
  getAiSdkProvider: jest.fn(),
}));

function mockProvider(
  id: string,
  models_dev_id: string | undefined,
  models: ReadonlyArray<DirectByokTypes.DirectByokModel>,
  openrouter_inference_provider_id?: string
) {
  return {
    id,
    models_dev_id,
    openrouter_inference_provider_id,
    models: async () => models,
    ...jest.requireActual<typeof DirectByokTypes>('./types').apiKeyUpstream({
      apiUrl: `https://${id}.example.com/v1`,
      supportedChatApis: ['chat_completions'],
      responseTransforms: null,
    }),
  };
}

function mockModel(id: string, catalog_model_id?: string): DirectByokTypes.DirectByokModel {
  return { id, name: id, context_length: 4096, max_completion_tokens: 1024, catalog_model_id };
}

const FREE_CATALOG_MODEL_ID = 'vendor/free-model:free';

jest.mock('./direct-byok-definitions', () => {
  const providers = [
    mockProvider('synthetic', 'synthetic', [
      mockModel('hf:moonshotai/Kimi-K2.6', 'moonshotai/kimi-k2.6'),
      mockModel('hf:moonshotai/Kimi-K2.6-fast', 'moonshotai/kimi-k2.6'),
      mockModel('hf:example/finetune'),
      mockModel('hf:moonshotai/retired', 'moonshotai/retired'),
      mockModel('hf:vendor/free-model', 'vendor/free-model:free'),
      mockModel(
        'hf:vendor/auto-small-free',
        jest.requireActual<typeof AutoModel>('@kilocode/web-shared/lib/ai-gateway/auto-model')
          .AUTO_SMALL_TARGET_MODELS.free
      ),
    ]),
    mockProvider(
      'zai-coding',
      'zai-coding-plan',
      [mockModel('glm-5.2', 'z-ai/glm-5.2'), mockModel('kimi-k2.6', 'moonshotai/kimi-k2.6')],
      'z-ai'
    ),
    mockProvider('kimi-coding', undefined, [
      mockModel('moonshotai/kimi-k2.6', 'moonshotai/kimi-k2.6'),
    ]),
    mockProvider('morph-byok', 'morph', [mockModel('morph-v3-fast')]),
    mockProvider('chutes-byok', 'chutes', [mockModel('moonshotai/retired', 'moonshotai/retired')]),
  ];
  return { __esModule: true, default: providers, directByokProviderList: providers };
});

const mockedKeys = jest.mocked(getEnabledByokProviders);
const mockedIsValid = jest.mocked(isValidOpenRouterModelId);
const mockedResolveAlias = jest.mocked(resolveOpenRouterModelAlias);
const mockedStoredModels = jest.mocked(getOpenRouterModelsMetadataFromDatabase);

const ALIAS_TARGETS: Record<string, string> = {
  '~moonshotai/kimi-latest': 'moonshotai/kimi-k2.6',
  '~z-ai/glm-latest': 'z-ai/glm-5.2',
  '~moonshotai/retired-latest': 'moonshotai/retired',
  '~example/unknown-latest': 'example/unknown',
};

function provider(id: string) {
  const found = findDirectByokProvider(id);
  if (!found) throw new Error(`no provider ${id}`);
  return found;
}

function keys(entries: Record<string, boolean>): EnabledByokProvider[] {
  return Object.entries(entries).map(([providerId, serveCatalogModels]) => ({
    providerId: providerId as EnabledByokProvider['providerId'],
    serveCatalogModels,
  }));
}

beforeEach(() => {
  jest.clearAllMocks();
  mockedIsValid.mockImplementation(async modelId => modelId !== 'moonshotai/retired');
  mockedResolveAlias.mockImplementation(async modelId => ALIAS_TARGETS[modelId] ?? modelId);
  mockedStoredModels.mockResolvedValue(
    Object.fromEntries(
      Object.entries(ALIAS_TARGETS).map(([id, slug]) => [id, { alias_target: { slug } }])
    ) as unknown as Awaited<ReturnType<typeof getOpenRouterModelsMetadataFromDatabase>>
  );
});

describe('catalog mode support', () => {
  test('requires a models.dev id and at least one current catalog mapping', async () => {
    expect(supportsCatalogMode(provider('synthetic'))).toBe(true);
    expect(supportsCatalogMode(provider('kimi-coding'))).toBe(false);
    await expect(offersCatalogMode(provider('synthetic'))).resolves.toBe(true);
    await expect(offersCatalogMode(provider('morph-byok'))).resolves.toBe(false);
    await expect(offersCatalogMode(provider('chutes-byok'))).resolves.toBe(false);
    await expect(offersCatalogMode(provider('kimi-coding'))).resolves.toBe(false);
  });

  test('lists the current catalog ids a provider serves with their primary model', async () => {
    const entries = await listCatalogModelsOfProvider(provider('synthetic'));

    expect(entries.map(({ catalogModelId, model }) => [catalogModelId, model.id])).toEqual([
      ['moonshotai/kimi-k2.6', 'hf:moonshotai/Kimi-K2.6'],
    ]);
  });
});

describe('free models in catalog mode', () => {
  test('does not list a free catalog id or the auto small free model', async () => {
    const entries = await listCatalogModelsOfProvider(provider('synthetic'));

    expect(entries.map(({ catalogModelId }) => catalogModelId)).toEqual(['moonshotai/kimi-k2.6']);
  });

  test('does not mark a free catalog id as served, and still marks paid ids', async () => {
    mockedKeys.mockResolvedValueOnce(keys({ synthetic: true }));

    const catalogIds = await getDirectByokCatalogModelIds({ type: 'user', id: 'user-id' });

    expect(catalogIds.has(FREE_CATALOG_MODEL_ID)).toBe(false);
    expect(catalogIds.has(AUTO_SMALL_TARGET_MODELS.free)).toBe(false);
    expect(catalogIds.has('moonshotai/kimi-k2.6')).toBe(true);
  });

  test('does not route a free catalog id, and still routes paid ids', async () => {
    await expect(findDirectByokCatalogModels(FREE_CATALOG_MODEL_ID)).resolves.toEqual([]);
    await expect(findDirectByokCatalogModels(AUTO_SMALL_TARGET_MODELS.free)).resolves.toEqual([]);
    await expect(findDirectByokCatalogModels('moonshotai/kimi-k2.6')).resolves.not.toEqual([]);
  });

  test('does not map a bespoke model to a free catalog id', async () => {
    await expect(
      getDirectByokCatalogModelId(mockModel('hf:vendor/free-model', FREE_CATALOG_MODEL_ID))
    ).resolves.toBeNull();
    await expect(
      getDirectByokCatalogModelId(mockModel('hf:moonshotai/Kimi-K2.6', 'moonshotai/kimi-k2.6'))
    ).resolves.toBe('moonshotai/kimi-k2.6');
  });
});

describe('direct BYOK model lists in catalog mode', () => {
  test('omits bespoke entries of catalog-mode keys', async () => {
    mockedKeys.mockResolvedValueOnce(
      keys({ synthetic: true, 'zai-coding': false, 'kimi-coding': true })
    );

    const models = await getDirectByokModelsForUser('user-id');

    expect(models.map(entry => entry.id)).toEqual([
      'zai-coding/glm-5.2',
      'zai-coding/kimi-k2.6',
      'kimi-coding/moonshotai/kimi-k2.6',
    ]);
  });

  test('lists current catalog ids served by catalog-mode keys only', async () => {
    mockedKeys.mockResolvedValueOnce(
      keys({ synthetic: true, 'zai-coding': false, 'kimi-coding': true })
    );

    const catalogIds = await getDirectByokCatalogModelIds({ type: 'user', id: 'user-id' });

    expect([...catalogIds]).toEqual(['moonshotai/kimi-k2.6', '~moonshotai/kimi-latest']);
  });

  test('lists the policy slug and APIs of each key serving a catalog id, aliases included', async () => {
    mockedKeys.mockResolvedValueOnce(keys({ synthetic: true, 'zai-coding': true }));
    const chatCompletions = { chatApis: ['chat_completions'], clientApi: 'chat_completions' };

    const serving = await getDirectByokCatalogServing({ type: 'user', id: 'user-id' });

    const expected = [
      { ...chatCompletions, providerSlug: 'synthetic' },
      { ...chatCompletions, providerSlug: 'z-ai' },
    ];
    expect(serving.get('moonshotai/kimi-k2.6')).toEqual(expected);
    expect(serving.get('~moonshotai/kimi-latest')).toEqual(expected);
  });

  test('omits latest aliases that left the catalog', async () => {
    mockedKeys.mockResolvedValueOnce(keys({ synthetic: true }));
    mockedIsValid.mockImplementation(
      async modelId => modelId !== 'moonshotai/retired' && modelId !== '~moonshotai/kimi-latest'
    );

    const catalogIds = await getDirectByokCatalogModelIds({ type: 'user', id: 'user-id' });

    expect([...catalogIds]).toEqual(['moonshotai/kimi-k2.6']);
  });

  test.each([
    [
      'z-ai',
      ['moonshotai/kimi-k2.6', 'z-ai/glm-5.2', '~moonshotai/kimi-latest', '~z-ai/glm-latest'],
    ],
    ['synthetic', ['moonshotai/kimi-k2.6', '~moonshotai/kimi-latest']],
  ])(
    'lists only catalog ids a serving key provider passes the check for (%s)',
    async (allowedProviderId, expected) => {
      mockedKeys.mockResolvedValueOnce(keys({ synthetic: true, 'zai-coding': true }));
      const isServingAllowed = jest.fn(
        async (_catalogModelId: string, target: DirectByokPolicyTarget) =>
          target.kind === 'provider' && target.providerSlug === allowedProviderId
      );

      const catalogIds = await getDirectByokCatalogModelIds(
        { type: 'organization', id: 'org' },
        isServingAllowed
      );

      expect([...catalogIds]).toEqual(expected);
      expect(isServingAllowed).toHaveBeenCalledWith('moonshotai/kimi-k2.6', {
        kind: 'provider',
        providerSlug: 'synthetic',
      });
      expect(isServingAllowed).toHaveBeenCalledWith('~z-ai/glm-latest', {
        kind: 'provider',
        providerSlug: 'z-ai',
      });
    }
  );

  test('lists no latest aliases without catalog-mode keys', async () => {
    mockedKeys.mockResolvedValueOnce(keys({ 'zai-coding': false }));

    const catalogIds = await getDirectByokCatalogModelIds({ type: 'user', id: 'user-id' });

    expect([...catalogIds]).toEqual([]);
    expect(mockedStoredModels).not.toHaveBeenCalled();
  });
});

describe('findDirectByokCatalogModels', () => {
  test('reports only matching direct keys when the gateway catalog is incomplete', async () => {
    mockedIsValid.mockImplementationOnce(async (_id, missing) => {
      missing?.();
      return false;
    });
    const report = jest.fn();
    const matches = await findDirectByokCatalogModels(
      'moonshotai/kimi-k2.6',
      [provider('synthetic'), provider('morph-byok')],
      report
    );
    expect(matches).toEqual([]);
    expect(report.mock.calls).toEqual([
      [
        provider('synthetic'),
        expect.objectContaining({ catalog_model_id: 'moonshotai/kimi-k2.6' }),
      ],
    ]);
  });

  test('returns the primary model of each supporting provider in provider order', async () => {
    const found = await findDirectByokCatalogModels('moonshotai/kimi-k2.6');

    expect(found.map(({ provider, model }) => [provider.id, model.id])).toEqual([
      ['synthetic', 'hf:moonshotai/Kimi-K2.6'],
      ['zai-coding', 'kimi-k2.6'],
    ]);
  });

  test('reports unavailable catalog-capable providers and returns known matches', async () => {
    const unavailableModels = Object.assign(
      jest.fn(async () => []),
      {
        getWithSource: jest.fn(async () => ({ value: [], coldDefault: true })),
      }
    );
    const emptyModels = Object.assign(
      jest.fn(async () => []),
      {
        getWithSource: jest.fn(async () => ({ value: [], coldDefault: false })),
      }
    );
    const unavailableChutes = { ...provider('chutes-byok'), models: unavailableModels };
    const unavailableMorph = { ...provider('morph-byok'), models: unavailableModels };
    const emptyZai = { ...provider('zai-coding'), models: emptyModels };
    const nonCatalogKimi = { ...provider('kimi-coding'), models: unavailableModels };
    const synthetic = provider('synthetic');
    const onUnavailable = jest.fn();

    const found = await findDirectByokCatalogModels(
      '~moonshotai/kimi-latest',
      [unavailableChutes, emptyZai, unavailableMorph, synthetic, nonCatalogKimi],
      onUnavailable
    );

    expect(found.map(({ provider, model }) => [provider.id, model.id])).toEqual([
      ['synthetic', 'hf:moonshotai/Kimi-K2.6'],
    ]);
    expect(onUnavailable).toHaveBeenCalledTimes(2);
    expect(onUnavailable).toHaveBeenCalledWith(unavailableChutes);
    expect(onUnavailable).toHaveBeenCalledWith(unavailableMorph);
    expect(unavailableModels.getWithSource).toHaveBeenCalledTimes(2);
    expect(emptyModels.getWithSource).toHaveBeenCalledTimes(1);
  });

  test.each([
    FREE_CATALOG_MODEL_ID,
    AUTO_SMALL_TARGET_MODELS.free,
    'moonshotai/retired',
    '~moonshotai/retired-latest',
  ])('does not check provider availability for unservable id %s', async modelId => {
    const models = jest.fn(async () => []);
    const onUnavailable = jest.fn();

    await expect(
      findDirectByokCatalogModels(modelId, [{ ...provider('synthetic'), models }], onUnavailable)
    ).resolves.toEqual([]);
    expect(models).not.toHaveBeenCalled();
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  test('ignores unmapped and retired catalog ids', async () => {
    await expect(findDirectByokCatalogModels('example/unknown')).resolves.toEqual([]);
    mockedIsValid.mockResolvedValueOnce(false);
    await expect(findDirectByokCatalogModels('z-ai/glm-5.2')).resolves.toEqual([]);
  });

  test('serves a latest alias with the models that serve its target', async () => {
    const found = await findDirectByokCatalogModels('~moonshotai/kimi-latest');

    expect(found.map(({ provider, model }) => [provider.id, model.id])).toEqual([
      ['synthetic', 'hf:moonshotai/Kimi-K2.6'],
      ['zai-coding', 'kimi-k2.6'],
    ]);
  });

  test('ignores unknown, unmapped, retired and retired-target aliases', async () => {
    await expect(findDirectByokCatalogModels('~moonshotai/unknown-latest')).resolves.toEqual([]);
    await expect(findDirectByokCatalogModels('~example/unknown-latest')).resolves.toEqual([]);
    await expect(findDirectByokCatalogModels('~moonshotai/retired-latest')).resolves.toEqual([]);
    mockedIsValid.mockImplementation(async modelId => modelId !== '~z-ai/glm-latest');
    await expect(findDirectByokCatalogModels('~z-ai/glm-latest')).resolves.toEqual([]);
    mockedIsValid.mockImplementation(async modelId => modelId !== 'z-ai/glm-5.2');
    await expect(findDirectByokCatalogModels('~z-ai/glm-latest')).resolves.toEqual([]);
  });
});

describe('createDirectByokReferenceResolver', () => {
  test('translates bespoke ids of catalog-mode keys and leaves other ids unchanged', async () => {
    const resolve = createDirectByokReferenceResolver(
      keys({ synthetic: true, 'zai-coding': false })
    );

    await expect(resolve('synthetic/hf:moonshotai/kimi-k2.6-fast')).resolves.toBe(
      'moonshotai/kimi-k2.6'
    );
    await expect(resolve('synthetic/hf:example/finetune')).resolves.toBeNull();
    await expect(resolve('zai-coding/glm-5.2')).resolves.toBe('zai-coding/glm-5.2');
    await expect(resolve('openai/gpt-5')).resolves.toBe('openai/gpt-5');
    expect(mockedKeys).not.toHaveBeenCalled();
  });
});

describe('private provider models with their own catalog mode', () => {
  const PRIVATE_PROVIDER_ID = 'private-a1b2c3d4e5';
  const model = (id: string, serve_catalog_models?: boolean) => ({
    id,
    internal_id: id,
    context_length: 4096,
    max_completion_tokens: 1024,
    ...(serve_catalog_models !== undefined && { serve_catalog_models }),
  });
  const privateKey = (serveCatalogModels: boolean): EnabledByokProvider => ({
    providerId: PRIVATE_PROVIDER_ID,
    serveCatalogModels,
    privateProvider: {
      type: 'standard',
      credentials_type: 'api_key',
      name: 'Acme',
      base_url: 'https://llm.acme.example/v1',
      api_kinds: ['chat_completions'],
      reasoning_format: 'reasoning-details',
      send_prompt_cache_key: false,
      disable_url_suffix: false,
      send_max_completion_tokens: false,
      models: [
        model('moonshotai/kimi-k2.6', true),
        model('z-ai/glm-5.2'),
        model('acme/coder', false),
      ],
    },
  });

  test('serve only the catalog ids of the models in catalog mode', async () => {
    mockedKeys.mockResolvedValueOnce([privateKey(false)]);
    const offKey = await getDirectByokCatalogModelIds({ type: 'organization', id: 'org' });
    mockedKeys.mockResolvedValueOnce([privateKey(true)]);
    const onKey = await getDirectByokCatalogModelIds({ type: 'organization', id: 'org' });

    expect([...offKey]).toEqual(['moonshotai/kimi-k2.6', '~moonshotai/kimi-latest']);
    expect([...onKey]).toEqual([
      'moonshotai/kimi-k2.6',
      'z-ai/glm-5.2',
      '~moonshotai/kimi-latest',
      '~z-ai/glm-latest',
    ]);
  });

  test('resolve the bespoke ids of models in catalog mode only', async () => {
    const resolve = createDirectByokReferenceResolver([privateKey(false)]);

    await expect(resolve(`${PRIVATE_PROVIDER_ID}/moonshotai/kimi-k2.6`)).resolves.toBe(
      'moonshotai/kimi-k2.6'
    );
    await expect(resolve(`${PRIVATE_PROVIDER_ID}/z-ai/glm-5.2`)).resolves.toBe(
      `${PRIVATE_PROVIDER_ID}/z-ai/glm-5.2`
    );
    await expect(resolve(`${PRIVATE_PROVIDER_ID}/acme/coder`)).resolves.toBe(
      `${PRIVATE_PROVIDER_ID}/acme/coder`
    );
  });

  test('list the other models under their bespoke ids', async () => {
    mockedKeys.mockResolvedValueOnce([privateKey(true)]);

    const models = await getDirectByokModelsForUser('user-id');

    expect(models.map(entry => entry.id)).toEqual([`${PRIVATE_PROVIDER_ID}/acme/coder`]);
  });
});
