import { beforeEach, describe, expect, test } from '@jest/globals';
import type * as DirectByokTypes from './types';
import type * as AutoModel from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { AUTO_SMALL_TARGET_MODELS } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import type { EnabledByokProvider } from '@kilocode/web-shared/lib/ai-gateway/byok';
import { getEnabledByokProviders } from '@kilocode/web-shared/lib/ai-gateway/byok';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelLanguageModelIdsFromDatabase,
  isValidOpenRouterModelId,
  resolveOpenRouterModelAlias,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { getCustomPricingConfig } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing-config';
import type * as MapModelIdToVercelModule from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { getVercelModelIdOverrides } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import type { DirectByokProvider } from './types';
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
  type DirectByokCatalogServingCheck,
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
  getVercelLanguageModelIdsFromDatabase: jest.fn(async () => new Set()),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-pricing-config', () => ({
  getCustomPricingConfig: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel', () => ({
  ...jest.requireActual<typeof MapModelIdToVercelModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel'
  ),
  getVercelModelIdOverrides: jest.fn(),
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
    models: jest.fn(async () => models),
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

function mockTier(
  start_context_length: number,
  input: number,
  output: number,
  cache: { read?: number; write?: number }
) {
  return {
    start_context_length,
    input,
    output,
    cache_read: cache.read,
    cache_write: cache.write,
  };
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
    {
      ...mockProvider(
        'zai-coding-secondary',
        'zai-coding-plan',
        [mockModel('glm-5.2-secondary', 'z-ai/glm-5.2')],
        'z-ai'
      ),
      getModelChatApi: () => 'messages' as const,
      getModelChatApis: () => ['messages'] as const,
    },
  ];
  return { __esModule: true, default: providers, directByokProviderList: providers };
});

const mockedKeys = jest.mocked(getEnabledByokProviders);
const mockedIsValid = jest.mocked(isValidOpenRouterModelId);
const mockedResolveAlias = jest.mocked(resolveOpenRouterModelAlias);
const mockedStoredModels = jest.mocked(getOpenRouterModelsMetadataFromDatabase);
const mockedVercelIds = jest.mocked(getVercelLanguageModelIdsFromDatabase);
const mockedPricingConfig = jest.mocked(getCustomPricingConfig);
const mockedVercelOverrides = jest.mocked(getVercelModelIdOverrides);
const EMPTY_PRICING_CONFIG = { free_models: [], expensive_models: [] };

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
  mockedVercelIds.mockResolvedValue(new Set<string>());
  mockedVercelOverrides.mockResolvedValue(new Map());
  mockedPricingConfig.mockResolvedValue(EMPTY_PRICING_CONFIG);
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
  test('does not publish token rates for a coding plan with synced list prices', async () => {
    mockedKeys.mockResolvedValueOnce(keys({ 'zai-coding': false }));
    jest
      .mocked(provider('zai-coding').models)
      .mockResolvedValueOnce([{ ...mockModel('glm-5.2'), pricing: [mockTier(0, 1, 2, {})] }]);
    expect(await getDirectByokModelsForUser('user-id')).toMatchObject([
      {
        id: 'zai-coding/glm-5.2',
        isFree: false,
        pricing: { prompt: '0.0000000', completion: '0.0000000' },
      },
    ]);
  });

  test('publishes Synthetic rates per token for bespoke ids and keeps unpriced models listed', async () => {
    mockedKeys.mockResolvedValueOnce(keys({ synthetic: false }));
    jest.mocked(provider('synthetic').models).mockResolvedValueOnce([
      {
        ...mockModel('hf:deepseek-ai/deepseek-v4.1-flash-1017'),
        pricing: [mockTier(0, 0.6, 1.2, { read: 0.03 })],
      },
      {
        ...mockModel('infinite:small:vision'),
        pricing: [mockTier(0, 0, 0, { read: 0 })],
      },
      mockModel('unpriced'),
    ]);

    const models = await getDirectByokModelsForUser('user-id');

    expect(models).toMatchObject([
      {
        id: 'synthetic/hf:deepseek-ai/deepseek-v4.1-flash-1017',
        isFree: false,
        pricing: {
          prompt: '0.000000600000',
          completion: '0.000001200000',
          internal_reasoning: '0.000001200000',
          input_cache_read: '0.000000030000',
        },
      },
      {
        id: 'synthetic/infinite:small:vision',
        isFree: false,
        pricing: {
          prompt: '0.000000000000',
          completion: '0.000000000000',
          input_cache_read: '0.000000000000',
        },
      },
      {
        id: 'synthetic/unpriced',
        isFree: false,
        pricing: {
          prompt: '0.0000000',
          completion: '0.0000000',
          internal_reasoning: '0',
          input_cache_read: '0.00000000',
        },
      },
    ]);
    expect(models[0].pricing.input_cache_write).toBeUndefined();
  });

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

  test('evaluates serving checks concurrently and preserves model and provider order', async () => {
    mockedKeys.mockResolvedValueOnce(
      keys({ synthetic: true, 'zai-coding': true, 'zai-coding-secondary': true })
    );
    let inFlight = 0;
    let maxInFlight = 0;
    let callIndex = 0;
    const isServingAllowed = jest.fn(
      async (_catalogModelId: string, _target: DirectByokPolicyTarget) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const index = callIndex++;
        for (let tick = 6 - index; tick > 0; tick--) await Promise.resolve();
        inFlight--;
        return true;
      }
    );

    const serving = await getDirectByokCatalogServing(
      { type: 'organization', id: 'org' },
      isServingAllowed
    );

    expect(maxInFlight).toBeGreaterThan(1);
    expect([...serving.keys()]).toEqual([
      'moonshotai/kimi-k2.6',
      'z-ai/glm-5.2',
      '~moonshotai/kimi-latest',
      '~z-ai/glm-latest',
    ]);
    expect(serving.get('moonshotai/kimi-k2.6')?.map(entry => entry.providerSlug)).toEqual([
      'synthetic',
      'z-ai',
    ]);
    expect(serving.get('z-ai/glm-5.2')).toEqual([
      { providerSlug: 'z-ai', chatApis: ['chat_completions'], clientApi: 'chat_completions' },
      { providerSlug: 'z-ai', chatApis: ['messages'], clientApi: 'messages' },
    ]);
  });

  test('checks each model and policy target once while keeping every serving key', async () => {
    mockedKeys.mockResolvedValueOnce(keys({ 'zai-coding': true, 'zai-coding-secondary': true }));
    const isServingAllowed = jest.fn(
      async (_catalogModelId: string, _target: DirectByokPolicyTarget) => true
    );

    const serving = await getDirectByokCatalogServing(
      { type: 'organization', id: 'org' },
      isServingAllowed
    );

    const glmCalls = isServingAllowed.mock.calls.filter(
      ([catalogModelId]) => catalogModelId === 'z-ai/glm-5.2'
    );
    expect(glmCalls).toEqual([['z-ai/glm-5.2', { kind: 'provider', providerSlug: 'z-ai' }]]);
    expect(serving.get('z-ai/glm-5.2')).toEqual([
      { providerSlug: 'z-ai', chatApis: ['chat_completions'], clientApi: 'chat_completions' },
      { providerSlug: 'z-ai', chatApis: ['messages'], clientApi: 'messages' },
    ]);
  });

  test('prepares the serving check with every catalog model id in one pass', async () => {
    mockedKeys.mockResolvedValueOnce(keys({ synthetic: true, 'zai-coding': true }));
    const preparedCheck = jest.fn(async () => true);
    const forCatalogModels = jest.fn(async (_catalogModelIds: readonly string[]) => preparedCheck);
    const isServingAllowed = Object.assign(
      jest.fn(async () => true),
      {
        forCatalogModels,
      }
    ) as unknown as DirectByokCatalogServingCheck;

    await getDirectByokCatalogServing({ type: 'organization', id: 'org' }, isServingAllowed);

    expect(forCatalogModels).toHaveBeenCalledTimes(1);
    expect(forCatalogModels).toHaveBeenCalledWith([
      'moonshotai/kimi-k2.6',
      'z-ai/glm-5.2',
      '~moonshotai/kimi-latest',
      '~z-ai/glm-latest',
    ]);
  });

  test('skips validating latest aliases whose target is not served', async () => {
    mockedKeys.mockResolvedValueOnce(keys({ synthetic: true }));
    mockedIsValid.mockClear();

    const catalogIds = await getDirectByokCatalogModelIds({ type: 'user', id: 'user-id' });

    expect([...catalogIds]).toEqual(['moonshotai/kimi-k2.6', '~moonshotai/kimi-latest']);
    expect(mockedIsValid).not.toHaveBeenCalledWith('~moonshotai/retired-latest');
    expect(mockedIsValid).not.toHaveBeenCalledWith('~example/unknown-latest');
    expect(mockedIsValid).toHaveBeenCalledWith('~moonshotai/kimi-latest');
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
  test('batches cold provider model-list reads into one query', async () => {
    const { readDb } = jest.requireMock<{ readDb: { select?: jest.Mock } }>(
      '@kilocode/web-shared/lib/drizzle'
    );
    const originalSelect = readDb.select;
    const limit = jest.fn();
    const where = jest.fn(() =>
      Object.assign(
        Promise.resolve([
          {
            provider_id: 'chutes-byok',
            models: [mockModel('chutes-model', 'moonshotai/kimi-k2.6')],
          },
          {
            provider_id: 'synthetic',
            models: [mockModel('synthetic-model', 'moonshotai/kimi-k2.6')],
          },
        ]),
        { limit }
      )
    );
    const from = jest.fn(() => ({ where }));
    const select = jest.fn(() => ({ from }));
    readDb.select = select;

    try {
      const { cachedDirectByokModelList } = await import('./model-list');
      const chutes = {
        ...mockProvider('chutes-byok', 'chutes-models-dev', []),
        models: cachedDirectByokModelList('chutes-byok'),
      } as DirectByokProvider;
      const synthetic = {
        ...mockProvider('synthetic', 'synthetic-models-dev', []),
        models: cachedDirectByokModelList('synthetic'),
      } as DirectByokProvider;

      const results = await findDirectByokCatalogModels('moonshotai/kimi-k2.6', [
        chutes,
        synthetic,
      ]);

      expect(select).toHaveBeenCalledTimes(1);
      expect(limit).not.toHaveBeenCalled();
      expect(results.map(({ provider, model }) => [provider.id, model.id])).toEqual([
        ['chutes-byok', 'chutes-model'],
        ['synthetic', 'synthetic-model'],
      ]);
    } finally {
      if (originalSelect === undefined) delete readDb.select;
      else readDb.select = originalSelect;
    }
  });

  test('returns the primary model of each supporting provider in provider order', async () => {
    const found = await findDirectByokCatalogModels('moonshotai/kimi-k2.6');

    expect(found.map(({ provider, model }) => [provider.id, model.id])).toEqual([
      ['synthetic', 'hf:moonshotai/Kimi-K2.6'],
      ['zai-coding', 'kimi-k2.6'],
    ]);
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
        {
          ...model('acme/coder', false),
          pricing: [
            mockTier(0, 1, 2, { write: 1.25 }),
            mockTier(2048, 3, 4, { read: 0.5, write: 3.75 }),
          ],
        },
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

  test('list the other models under their bespoke ids with first-tier private pricing', async () => {
    mockedKeys.mockResolvedValueOnce([privateKey(true)]);

    const models = await getDirectByokModelsForUser('user-id');

    expect(models.map(entry => entry.id)).toEqual([`${PRIVATE_PROVIDER_ID}/acme/coder`]);
    expect(models[0].pricing).toMatchObject({
      prompt: '0.000001000000',
      completion: '0.000002000000',
      internal_reasoning: '0.000002000000',
      input_cache_write: '0.000001250000',
    });
    expect(models[0].pricing.input_cache_read).toBeUndefined();
  });
});

describe('servable catalog snapshot caching', () => {
  test('validates candidate catalog models concurrently and reuses results per snapshot', async () => {
    const models = [
      mockModel('m1', 'vendor/one'),
      mockModel('m2', 'vendor/two'),
      mockModel('m3', 'vendor/three'),
    ];
    const candidate = mockProvider(
      'concurrency-byok',
      'models-dev',
      models
    ) as unknown as DirectByokProvider;
    let inFlight = 0;
    let maxInFlight = 0;
    mockedIsValid.mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>(resolve => setImmediate(resolve));
      inFlight--;
      return true;
    });

    const entries = await listCatalogModelsOfProvider(candidate);
    expect(entries.map(({ catalogModelId }) => catalogModelId)).toEqual([
      'vendor/one',
      'vendor/two',
      'vendor/three',
    ]);
    expect(maxInFlight).toBe(3);
    expect(mockedIsValid).toHaveBeenCalledTimes(3);

    const cached = await listCatalogModelsOfProvider(candidate);
    expect(cached).not.toBe(entries);
    expect(cached.map(({ catalogModelId }) => catalogModelId)).toEqual([
      'vendor/one',
      'vendor/two',
      'vendor/three',
    ]);
    expect(mockedIsValid).toHaveBeenCalledTimes(3);
  });

  test('recomputes servable catalog models when a model or catalog snapshot changes', async () => {
    const candidate = mockProvider('snapshot-byok', 'models-dev', [
      mockModel('a', 'vendor/a'),
      mockModel('b', 'vendor/b'),
    ]) as unknown as DirectByokProvider;

    await listCatalogModelsOfProvider(candidate);
    expect(mockedIsValid).toHaveBeenCalledTimes(2);
    await listCatalogModelsOfProvider(candidate);
    expect(mockedIsValid).toHaveBeenCalledTimes(2);

    mockedStoredModels.mockResolvedValue({});
    await listCatalogModelsOfProvider(candidate);
    expect(mockedIsValid).toHaveBeenCalledTimes(4);
    await listCatalogModelsOfProvider(candidate);
    expect(mockedIsValid).toHaveBeenCalledTimes(4);

    mockedPricingConfig.mockResolvedValue({
      free_models: [],
      expensive_models: ['vendor/b'],
    });
    await listCatalogModelsOfProvider(candidate);
    expect(mockedIsValid).toHaveBeenCalledTimes(6);

    mockedVercelIds.mockResolvedValue(new Set(['vendor/a']));
    await listCatalogModelsOfProvider(candidate);
    expect(mockedIsValid).toHaveBeenCalledTimes(8);

    mockedVercelOverrides.mockResolvedValue(new Map([['vendor/a', 'vercel/vendor-a']]));
    await listCatalogModelsOfProvider(candidate);
    expect(mockedIsValid).toHaveBeenCalledTimes(10);
    await listCatalogModelsOfProvider(candidate);
    expect(mockedIsValid).toHaveBeenCalledTimes(10);

    const stubbedEnv = { ...process.env };
    delete stubbedEnv.VERCEL;
    stubbedEnv.NODE_ENV = 'development';
    stubbedEnv.FAKE_LLM_URL = 'http://127.0.0.1:9999';
    const env = jest.replaceProperty(process, 'env', stubbedEnv);
    try {
      await listCatalogModelsOfProvider(candidate);
      expect(mockedIsValid).toHaveBeenCalledTimes(12);
    } finally {
      env.restore();
    }

    jest.mocked(candidate.models).mockResolvedValue([mockModel('c', 'vendor/c')]);
    const refreshed = await listCatalogModelsOfProvider(candidate);
    expect(mockedIsValid).toHaveBeenCalledTimes(13);
    expect(refreshed.map(({ catalogModelId }) => catalogModelId)).toEqual(['vendor/c']);
  });
});
