import { beforeEach, describe, expect, test } from '@jest/globals';
import type * as DirectByokTypes from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import type { EnabledByokProvider } from '@kilocode/web-shared/lib/ai-gateway/byok';
import { isCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import {
  getProviderSlugsForModel,
  getProviderSlugsForModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelLanguageModelIdsFromDatabase,
  isValidOpenRouterModelId,
  resolveOpenRouterModelAlias,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { getCustomPricingConfig } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing-config';
import type * as MapModelIdToVercelModule from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { getVercelModelIdOverrides } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import type { EffectiveOrganizationModelPolicy } from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import { getAllowedDirectByokCatalogServing } from './organization-inference-provider-user-byok';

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
    ...jest
      .requireActual<typeof DirectByokTypes>(
        '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types'
      )
      .apiKeyUpstream({
        apiUrl: `https://${id}.example.com/v1`,
        supportedChatApis: ['chat_completions'],
        responseTransforms: null,
      }),
  };
}

function mockModel(id: string, catalog_model_id: string): DirectByokTypes.DirectByokModel {
  return { id, name: id, context_length: 4096, max_completion_tokens: 1024, catalog_model_id };
}

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ readDb: {}, db: {} }));
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  getEnabledByokProviders: jest.fn(),
  getOrganizationByokProviderIds: jest.fn(async () => []),
  hasInferenceProviderUserByokForModel: jest.fn(async () => false),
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
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/direct-byok-definitions',
  () => {
    const providers = [
      mockProvider('synthetic', 'synthetic', [
        mockModel('hf:moonshotai/Kimi-K2.6', 'moonshotai/kimi-k2.6'),
      ]),
      mockProvider(
        'zai-coding',
        'zai-coding-plan',
        [mockModel('glm-5.2', 'z-ai/glm-5.2'), mockModel('kimi-k2.6', 'moonshotai/kimi-k2.6')],
        'z-ai'
      ),
    ];
    return { __esModule: true, default: providers, directByokProviderList: providers };
  }
);
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog', () => ({
  isCustomLlm: jest.fn(async () => false),
  findCustomLlm: jest.fn(async () => null),
  getPublicCustomLlmInferenceProviders: jest.fn(async () => null),
}));
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => ({
    getProviderSlugsForModel: jest.fn(),
    getProviderSlugsForModels: jest.fn(),
  })
);

const mockedIsCustomLlm = jest.mocked(isCustomLlm);
const mockedProviderSlugsForModel = jest.mocked(getProviderSlugsForModel);
const mockedProviderSlugsForModels = jest.mocked(getProviderSlugsForModels);
const mockedIsValid = jest.mocked(isValidOpenRouterModelId);
const mockedResolveAlias = jest.mocked(resolveOpenRouterModelAlias);
const mockedStoredModels = jest.mocked(getOpenRouterModelsMetadataFromDatabase);
const mockedPricingConfig = jest.mocked(getCustomPricingConfig);

const ALIAS_TARGETS: Record<string, string> = {
  '~moonshotai/kimi-latest': 'moonshotai/kimi-k2.6',
  '~z-ai/glm-latest': 'z-ai/glm-5.2',
};

function keys(entries: Record<string, boolean>): EnabledByokProvider[] {
  return Object.entries(entries).map(([providerId, serveCatalogModels]) => ({
    providerId: providerId as EnabledByokProvider['providerId'],
    serveCatalogModels,
  }));
}

function policy(
  overrides: Partial<EffectiveOrganizationModelPolicy> = {}
): EffectiveOrganizationModelPolicy {
  return {
    requireModelInCurrentSnapshot: false,
    organizationModelDenyList: [],
    memberGrant: { mode: 'unrestricted' },
    policyRevision: 1,
    customLlmGrantee: { organizationId: 'org-1', groupIds: [] },
    ...overrides,
  };
}

const CATALOG_MODEL_IDS = [
  'moonshotai/kimi-k2.6',
  'z-ai/glm-5.2',
  '~moonshotai/kimi-latest',
  '~z-ai/glm-latest',
];

beforeEach(() => {
  jest.clearAllMocks();
  mockedIsCustomLlm.mockImplementation(async () => false);
  mockedIsValid.mockImplementation(async () => true);
  mockedResolveAlias.mockImplementation(async modelId => ALIAS_TARGETS[modelId] ?? modelId);
  mockedStoredModels.mockResolvedValue(
    Object.fromEntries(
      Object.entries(ALIAS_TARGETS).map(([id, slug]) => [id, { alias_target: { slug } }])
    ) as unknown as Awaited<ReturnType<typeof getOpenRouterModelsMetadataFromDatabase>>
  );
  mockedPricingConfig.mockResolvedValue({ free_models: [], expensive_models: [] });
  jest.mocked(getVercelLanguageModelIdsFromDatabase).mockResolvedValue(new Set<string>());
  jest.mocked(getVercelModelIdOverrides).mockResolvedValue(new Map());
  mockedProviderSlugsForModels.mockImplementation(
    async ids => new Map(ids.map(id => [id, new Set(['openrouter'])]))
  );
  mockedProviderSlugsForModel.mockResolvedValue(new Set(['openrouter']));
});

describe('allowed catalog-mode direct BYOK serving', () => {
  test('resolves provider slugs in one batch and checks isCustomLlm once per model id', async () => {
    const enabledKeys = keys({ synthetic: true, 'zai-coding': true });
    const testPolicy = policy({
      memberGrant: { mode: 'organization_baseline' },
      organizationProviderCeiling: ['synthetic', 'z-ai'],
    });

    const serving = await getAllowedDirectByokCatalogServing('org-1', testPolicy, enabledKeys);

    expect([...serving.keys()]).toEqual(CATALOG_MODEL_IDS);
    expect(serving.get('moonshotai/kimi-k2.6')?.map(entry => entry.providerSlug)).toEqual([
      'synthetic',
      'z-ai',
    ]);
    expect(mockedProviderSlugsForModels).toHaveBeenCalledTimes(1);
    expect(mockedProviderSlugsForModels).toHaveBeenCalledWith(CATALOG_MODEL_IDS);
    expect(mockedProviderSlugsForModel).not.toHaveBeenCalled();
    expect(mockedIsCustomLlm).toHaveBeenCalledTimes(CATALOG_MODEL_IDS.length);
    const checkedModelIds = mockedIsCustomLlm.mock.calls.map(([modelId]) => modelId);
    expect(new Set(checkedModelIds)).toEqual(new Set(CATALOG_MODEL_IDS));
    expect(checkedModelIds).toHaveLength(CATALOG_MODEL_IDS.length);
  });

  test('does no provider lookups under an unrestricted policy', async () => {
    const enabledKeys = keys({ synthetic: true, 'zai-coding': true });

    const serving = await getAllowedDirectByokCatalogServing('org-1', policy(), enabledKeys);

    expect([...serving.keys()]).toEqual(CATALOG_MODEL_IDS);
    expect(mockedProviderSlugsForModels).not.toHaveBeenCalled();
    expect(mockedProviderSlugsForModel).not.toHaveBeenCalled();
    expect(mockedIsCustomLlm).toHaveBeenCalledTimes(CATALOG_MODEL_IDS.length);
  });

  test('enforces the provider ceiling for provider keys but not private providers', async () => {
    const privateKey: EnabledByokProvider = {
      providerId: 'private-a1b2c3d4e5',
      serveCatalogModels: true,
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
          {
            id: 'acme/private-model',
            internal_id: 'acme/private-model',
            context_length: 4096,
            max_completion_tokens: 1024,
          },
        ],
      },
    };
    const enabledKeys = [...keys({ 'zai-coding': true }), privateKey];
    const testPolicy = policy({
      memberGrant: { mode: 'organization_baseline' },
      organizationProviderCeiling: ['synthetic'],
    });

    const serving = await getAllowedDirectByokCatalogServing('org-1', testPolicy, enabledKeys);

    expect([...serving.keys()]).toEqual(['acme/private-model']);
    expect(serving.get('acme/private-model')).toEqual([
      { chatApis: ['chat_completions'], clientApi: 'chat_completions' },
    ]);
    expect(mockedProviderSlugsForModels).toHaveBeenCalledTimes(1);
    expect(mockedProviderSlugsForModel).not.toHaveBeenCalled();
  });
});
