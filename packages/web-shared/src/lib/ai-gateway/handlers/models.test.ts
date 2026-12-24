import { beforeEach, describe, expect, test } from '@jest/globals';
import { ENKRYPT_STALE_AFTER_MS } from '@kilocode/db/schema-types';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import type * as Enkrypt from '@kilocode/web-shared/lib/model-stats/enkrypt';
import type * as Drizzle from '@kilocode/web-shared/lib/drizzle';
import { KILO_GATEWAY_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { invalidateCatalogResponseCache } from './catalog-cache-headers';
import { getPersonalModelList, handleModelsRequest } from './models';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getEnhancedOpenRouterModels: jest.fn(),
  buildAutoModelCatalogEntry: (model: { id: string; name: string }) => ({
    id: model.id,
    name: model.name,
  }),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-routers', () => ({
  listUsableCustomRouters: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  getDirectByokModels: jest.fn(),
  getDirectByokModelsForUser: jest.fn(),
  getDirectByokCatalogServing: jest.fn(async () => new Map()),
  getDirectByokCatalogServingForKeys: jest.fn(async () => new Map()),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  addDirectByokCatalogAvailability: jest.requireActual('@kilocode/web-shared/lib/ai-gateway/byok')
    .addDirectByokCatalogAvailability,
  addUserByokAvailability: jest.fn(),
  getEnabledByokProviders: jest.fn(),
  getUserByokProviderIds: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing', () => ({
  prepareOpenAiChatGptByokEligibility: jest.fn(),
  tagOpenAiChatGptByokModels: jest.fn((_userId: string, models: unknown[]) => models),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models', () => ({
  prepareClaudeBillingByokEligibility: jest.fn(),
  tagClaudeBillingByokModels: jest.fn((_owner: unknown, models: unknown[]) => models),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-models', () => ({
  getAvailableModelsForOrganization: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache', () => ({
  getCachedRoutingTable: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-model/resolution', () => ({
  getAutoFreeCandidates: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ readDb: {} }));
jest.mock('@kilocode/web-shared/lib/model-stats/enkrypt', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/model-stats/enkrypt'),
  getEnkryptBenchmarks: jest.fn(async () => null),
  publishEnkryptModels: jest.fn(),
}));

const { getUserFromAuth } = jest.requireMock('@kilocode/web-shared/lib/user/server');
const { getEnhancedOpenRouterModels } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter'
);
const {
  getDirectByokModels,
  getDirectByokModelsForUser,
  getDirectByokCatalogServing,
  getDirectByokCatalogServingForKeys,
} = jest.requireMock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok');
const { addUserByokAvailability, getEnabledByokProviders, getUserByokProviderIds } =
  jest.requireMock('@kilocode/web-shared/lib/ai-gateway/byok');
const { prepareOpenAiChatGptByokEligibility, tagOpenAiChatGptByokModels } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing'
);
const { prepareClaudeBillingByokEligibility, tagClaudeBillingByokModels } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models'
);
const { getAvailableModelsForOrganization } = jest.requireMock(
  '@kilocode/web-shared/lib/organizations/organization-models'
);
const { getCachedRoutingTable } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache'
);
const { getAutoFreeCandidates } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/auto-model/resolution'
);
const { listUsableCustomRouters } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/custom-routers'
);
const { getEnkryptBenchmarks, publishEnkryptModels } = jest.requireMock<typeof Enkrypt>(
  '@kilocode/web-shared/lib/model-stats/enkrypt'
);
const { readDb } = jest.requireMock<typeof Drizzle>('@kilocode/web-shared/lib/drizzle');

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetEnhancedOpenRouterModels = jest.mocked(getEnhancedOpenRouterModels);
const mockedGetEnkryptBenchmarks = jest.mocked(getEnkryptBenchmarks);
const mockedGetDirectByokModels = jest.mocked(getDirectByokModels);
const mockedGetDirectByokModelsForUser = jest.mocked(getDirectByokModelsForUser);
const mockedGetDirectByokCatalogServing = jest.mocked(getDirectByokCatalogServing);
const mockedGetDirectByokCatalogServingForKeys = jest.mocked(getDirectByokCatalogServingForKeys);
const mockedAddUserByokAvailability = jest.mocked(addUserByokAvailability);
const mockedGetEnabledByokProviders = jest.mocked(getEnabledByokProviders);
const mockedGetUserByokProviderIds = jest.mocked(getUserByokProviderIds);
const mockedPrepareOpenAiChatGptByokEligibility = jest.mocked(prepareOpenAiChatGptByokEligibility);
const mockedTagOpenAiChatGptByokModels = jest.mocked(tagOpenAiChatGptByokModels);
const mockedPrepareClaudeBillingByokEligibility = jest.mocked(prepareClaudeBillingByokEligibility);
const mockedTagClaudeBillingByokModels = jest.mocked(tagClaudeBillingByokModels);
const mockedPublishEnkryptModels = jest.mocked(publishEnkryptModels);
const mockedGetAvailableModelsForOrganization = jest.mocked(getAvailableModelsForOrganization);
const mockedGetCachedRoutingTable = jest.mocked(getCachedRoutingTable);
const mockedGetAutoFreeCandidates = jest.mocked(getAutoFreeCandidates);
const mockedListUsableCustomRouters = jest.mocked(listUsableCustomRouters);

const PUBLIC_CACHE_CONTROL = 'public, max-age=0, s-maxage=60, stale-while-revalidate=60';

function request(headers?: Record<string, string>, method = 'GET') {
  return new Request('https://example.test/api/v1/models', { method, headers });
}

function makeModel(id: string): OpenRouterCatalogModel {
  return {
    id,
    name: id,
    created: 0,
    description: '',
    architecture: {
      input_modalities: ['text'],
      output_modalities: ['text'],
      tokenizer: 'test',
    },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0', completion: '0' },
    context_length: 0,
  };
}

function makeEnkryptSnapshot(observedAt: number, ingestedAt: string) {
  return {
    entries: [
      {
        stat: {
          openrouterId: 'public/model',
          isActive: true,
          isStealth: false,
          benchmarks: {
            enkrypt: {
              model_name: 'public/model',
              provider: 'Test Provider',
              source: 'Enkrypt AI',
              ingestedAt,
              evaluatedAt: null,
            },
          },
        },
      },
    ],
    observedAt,
    generation: 0,
    customLlmIds: new Set<string>(),
  };
}

describe('GET /api/openrouter/models', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      organizationId: null,
      authFailedResponse: null,
    } as never);
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({ data: [makeModel('public/model')] });
    mockedGetEnkryptBenchmarks.mockResolvedValue(null);
    mockedGetDirectByokModels.mockResolvedValue([]);
    mockedGetDirectByokModelsForUser.mockImplementation(async (userId: string) =>
      mockedGetDirectByokModels(
        await mockedGetEnabledByokProviders(readDb, { type: 'user', id: userId })
      )
    );
    mockedGetEnabledByokProviders.mockResolvedValue([]);
    mockedGetUserByokProviderIds.mockResolvedValue([]);
    mockedGetDirectByokCatalogServing.mockResolvedValue(new Map());
    mockedGetDirectByokCatalogServingForKeys.mockResolvedValue(new Map());
    mockedTagOpenAiChatGptByokModels.mockImplementation(
      (_userId: string, models: OpenRouterCatalogModel[]) => models
    );
    mockedTagClaudeBillingByokModels.mockImplementation(
      (_owner: unknown, models: OpenRouterCatalogModel[]) => models
    );
    mockedPrepareOpenAiChatGptByokEligibility.mockImplementation(async (owner: never) => ({
      kind: 'active' as const,
      servedModelIds: async () => new Set<string>(),
      tagModels: async (models: OpenRouterCatalogModel[]) =>
        mockedTagOpenAiChatGptByokModels(owner, models),
    }));
    mockedPrepareClaudeBillingByokEligibility.mockImplementation(async (owner: never) => ({
      kind: 'active' as const,
      tagModels: async (models: OpenRouterCatalogModel[]) =>
        mockedTagClaudeBillingByokModels(owner, models),
    }));
    mockedPublishEnkryptModels.mockImplementation(
      jest.requireActual<typeof Enkrypt>('@kilocode/web-shared/lib/model-stats/enkrypt')
        .publishEnkryptModels
    );
    mockedGetAvailableModelsForOrganization.mockResolvedValue({ data: [] });
    mockedGetCachedRoutingTable.mockResolvedValue(null);
    mockedGetAutoFreeCandidates.mockResolvedValue([]);
    mockedListUsableCustomRouters.mockResolvedValue([]);
  });

  test('builds the public catalog for the request country', async () => {
    await handleModelsRequest(request({ 'x-vercel-ip-country': 'cu' }));

    expect(mockedGetEnhancedOpenRouterModels).toHaveBeenCalledWith(
      expect.objectContaining({ countryCode: 'CU' })
    );
    expect(mockedGetEnhancedOpenRouterModels.mock.calls[0]?.[0]?.fromDb).toBe(readDb);
    expect(mockedGetEnkryptBenchmarks).toHaveBeenCalledTimes(1);
    expect(mockedGetEnkryptBenchmarks.mock.calls[0]?.[0]?.fromDb).toBe(readDb);
  });

  test('builds the organization catalog for the request country', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: 'org-1',
      authFailedResponse: null,
    } as never);
    mockedGetAvailableModelsForOrganization.mockResolvedValue({ data: [] } as never);

    await handleModelsRequest(request({ 'x-vercel-ip-country': 'CU' }));

    expect(mockedGetAvailableModelsForOrganization).toHaveBeenCalledWith(
      'org-1',
      { type: 'member', kiloUserId: 'user-id' },
      'member',
      { fromDb: {}, countryCode: 'CU', organizationBot: false, includeEnkrypt: false }
    );
  });

  test('builds an unrestricted catalog without a request country', async () => {
    await handleModelsRequest(request());

    expect(mockedGetEnhancedOpenRouterModels).toHaveBeenCalledWith(
      expect.objectContaining({ countryCode: null })
    );
    expect(mockedGetEnhancedOpenRouterModels.mock.calls[0]?.[0]?.fromDb).toBe(readDb);
  });

  test('labels an unexpected upstream catalog shape for the request country', async () => {
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({ error: 'upstream error' } as never);

    const response = await handleModelsRequest(request({ 'x-vercel-ip-country': 'CU' }));

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(response.headers.get('Vary')).toBe('Authorization, x-vercel-ip-country');
    expect(response.headers.get('ETag')).toMatch(/^"[0-9a-f]{64}"$/);
    await expect(response.json()).resolves.toEqual({ error: 'upstream error' });
  });

  test('leaves BYOK availability undefined for unauthenticated requests', async () => {
    const response = await handleModelsRequest(request());

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(response.headers.get('Vary')).toBe('Authorization, x-vercel-ip-country');
    expect(response.headers.get('ETag')).toMatch(/^"[0-9a-f]{64}"$/);
    await expect(response.json()).resolves.toEqual({ data: [makeModel('public/model')] });
    expect(mockedGetUserByokProviderIds).not.toHaveBeenCalled();
    expect(mockedGetEnabledByokProviders).not.toHaveBeenCalled();
    expect(mockedAddUserByokAvailability).not.toHaveBeenCalled();
    expect(mockedGetCachedRoutingTable).not.toHaveBeenCalled();
    expect(mockedGetAutoFreeCandidates).not.toHaveBeenCalled();
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      expectedAudience: KILO_GATEWAY_AUDIENCE,
    });
  });

  test('returns BYOK availability for regular and direct authenticated models', async () => {
    const publicModel = { ...makeModel('public/model'), isFree: true };
    const directModel = {
      ...makeModel('direct/model'),
      hasUserByokAvailable: true,
      isFree: false,
    };
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: null,
      authFailedResponse: null,
    } as never);
    const catalogServing = new Map([
      [
        'public/model',
        [{ chatApis: ['chat_completions' as const], clientApi: 'chat_completions' as const }],
      ],
    ]);
    const enabledKeys = [{ providerId: 'anthropic', serveCatalogModels: false }];
    mockedGetEnabledByokProviders.mockResolvedValue(enabledKeys);
    mockedGetDirectByokModels.mockResolvedValue([directModel] as never);
    mockedGetDirectByokCatalogServingForKeys.mockResolvedValue(catalogServing);
    mockedAddUserByokAvailability.mockResolvedValue([
      { ...publicModel, hasUserByokAvailable: true },
    ]);

    const response = await handleModelsRequest(request());

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('Vary')).toBeNull();
    await expect(response.json()).resolves.toEqual({
      data: [{ ...publicModel, hasUserByokAvailable: true, isFree: false }, directModel],
    });
    expect(mockedGetEnabledByokProviders).toHaveBeenCalledTimes(1);
    expect(mockedGetEnabledByokProviders).toHaveBeenCalledWith(readDb, {
      type: 'user',
      id: 'user-id',
    });
    expect(mockedGetDirectByokModels).toHaveBeenCalledWith(enabledKeys);
    expect(mockedGetDirectByokCatalogServingForKeys).toHaveBeenCalledWith(enabledKeys);
    expect(mockedAddUserByokAvailability).toHaveBeenCalledWith(expect.any(Array), ['anthropic']);
  });

  test('reads enabled BYOK keys once per authenticated catalog request', async () => {
    const enabledKeys = [{ providerId: 'anthropic', serveCatalogModels: true }];
    const model = makeModel('public/model');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: null,
      authFailedResponse: null,
    } as never);
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({ data: [model] });
    mockedGetEnabledByokProviders.mockResolvedValue(enabledKeys);
    mockedAddUserByokAvailability.mockResolvedValue([model]);

    const response = await handleModelsRequest(request());

    expect(response.status).toBe(200);
    expect(mockedGetEnabledByokProviders).toHaveBeenCalledTimes(1);
    expect(mockedGetDirectByokModels).toHaveBeenCalledWith(enabledKeys);
    expect(mockedGetDirectByokCatalogServingForKeys).toHaveBeenCalledWith(enabledKeys);
    expect(mockedGetDirectByokModelsForUser).not.toHaveBeenCalled();
  });

  test('tags models an enabled ChatGPT connection can serve', async () => {
    const openAiModel = makeModel('openai/gpt-5-nano');
    const otherModel = makeModel('anthropic/claude');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: null,
      authFailedResponse: null,
    } as never);
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({ data: [openAiModel, otherModel] });
    mockedAddUserByokAvailability.mockResolvedValue([openAiModel, otherModel]);
    mockedTagOpenAiChatGptByokModels.mockImplementation(
      (_userId: string, models: OpenRouterCatalogModel[]) =>
        models.map(model =>
          model.id === 'openai/gpt-5-nano' ? { ...model, hasUserByokAvailable: true } : model
        )
    );

    const response = await handleModelsRequest(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      data: [{ ...openAiModel, hasUserByokAvailable: true }, otherModel],
    });
    expect(mockedTagOpenAiChatGptByokModels).toHaveBeenCalledWith(
      { kiloUserId: 'user-id', organizationId: null },
      [openAiModel, otherModel]
    );
  });

  test('tags the personal list from the personal Claude billing link', async () => {
    const claudeModel = makeModel('anthropic/claude-sonnet-4.6');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: null,
    } as never);
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({ data: [claudeModel] });
    mockedAddUserByokAvailability.mockResolvedValue([claudeModel]);

    await handleModelsRequest(request());

    expect(mockedTagClaudeBillingByokModels).toHaveBeenCalledWith(
      { kind: 'personal', kiloUserId: 'user-id' },
      [claudeModel]
    );
  });

  test('adds auto-routing models from routing sources', async () => {
    const efficientModel = makeModel('kilo-auto/efficient');
    const freeModel = makeModel('kilo-auto/free');
    const balancedModel = makeModel('kilo-auto/balanced');
    const geminiModel = makeModel('google/gemini-2.5-flash');
    const gptMiniModel = makeModel('openai/gpt-5.4-mini');
    const poolsideModel = makeModel('poolside/laguna-m.1:free');
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({
      data: [efficientModel, freeModel, balancedModel, geminiModel, gptMiniModel, poolsideModel],
    });
    mockedGetAutoFreeCandidates.mockResolvedValue([
      'poolside/laguna-m.1:free',
      'missing/free-model',
    ]);
    mockedGetCachedRoutingTable.mockResolvedValue({
      routes: {
        'implementation/code_generation': [
          { model: 'google/gemini-2.5-flash' },
          { model: 'openai/gpt-5.4-mini' },
        ],
        'analysis/debugging': [
          { model: 'kilo-auto/balanced' },
          { model: 'google/gemini-2.5-flash' },
        ],
      },
    } as never);

    const response = await handleModelsRequest(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      data: [
        {
          ...efficientModel,
          autoRouting: {
            models: ['google/gemini-2.5-flash', 'openai/gpt-5.4-mini'],
          },
        },
        {
          ...freeModel,
          autoRouting: {
            models: ['poolside/laguna-m.1:free'],
          },
        },
        {
          ...balancedModel,
          autoRouting: {
            models: ['google/gemini-2.5-flash', 'openai/gpt-5.4-mini'],
          },
        },
        geminiModel,
        gptMiniModel,
        poolsideModel,
      ],
    });
  });

  test('adds auto-routing to organization models', async () => {
    const efficientModel = makeModel('kilo-auto/efficient');
    const allowedModel = makeModel('openai/gpt-5.4-mini');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: 'org-1',
      authFailedResponse: null,
    } as never);
    mockedGetAvailableModelsForOrganization.mockResolvedValue({
      data: [efficientModel, allowedModel],
    } as never);
    mockedGetCachedRoutingTable.mockResolvedValue({
      routes: {
        'implementation/code_generation': [{ model: allowedModel.id }],
      },
    } as never);

    const response = await handleModelsRequest(request());

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    await expect(response.json()).resolves.toEqual({
      data: [
        {
          ...efficientModel,
          autoRouting: {
            models: [allowedModel.id],
          },
        },
        allowedModel,
      ],
    });
  });

  test('adds the custom routers usable in the organization context', async () => {
    const allowedModel = makeModel('openai/gpt-5.4-mini');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: 'org-1',
      authFailedResponse: null,
    } as never);
    mockedGetAvailableModelsForOrganization.mockResolvedValue({ data: [allowedModel] } as never);
    mockedListUsableCustomRouters.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000001',
        ownerType: 'org',
        ownerId: 'org-1',
        slug: 'team',
        name: 'Team',
        baseRouter: 'efficient',
        mode: 'cost_per_accuracy',
        entries: [
          { kind: 'gateway', model: allowedModel.id },
          { kind: 'gateway', model: 'openai/denied' },
        ],
        defaultEntryKey: `gateway:${allowedModel.id}`,
      },
    ]);

    const response = await handleModelsRequest(request());

    expect(response.status).toBe(200);
    expect(mockedListUsableCustomRouters).toHaveBeenCalledWith({
      userId: 'user-id',
      organizationId: 'org-1',
    });
    await expect(response.json()).resolves.toEqual({
      data: [
        allowedModel,
        {
          id: 'kilo-auto/custom/org/team',
          name: 'Team',
          autoRouting: { models: [allowedModel.id] },
        },
      ],
    });
  });

  test('serves the catalog without custom routers when loading them fails', async () => {
    const publicModel = makeModel('public/model');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: null,
      authFailedResponse: null,
    } as never);
    mockedAddUserByokAvailability.mockResolvedValue([publicModel]);
    mockedListUsableCustomRouters.mockRejectedValue(new Error('database unavailable'));

    const response = await handleModelsRequest(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ data: [publicModel] });
  });

  test('serves the organization catalog without custom routers when loading them fails', async () => {
    const allowedModel = makeModel('openai/gpt-5.4-mini');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: 'org-1',
      authFailedResponse: null,
    } as never);
    mockedGetAvailableModelsForOrganization.mockResolvedValue({ data: [allowedModel] } as never);
    mockedListUsableCustomRouters.mockRejectedValue(new Error('database unavailable'));

    const response = await handleModelsRequest(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ data: [allowedModel] });
  });

  test('reuses the serialized public catalog for repeated requests with the same snapshot', async () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');

    const first = await handleModelsRequest(request());
    const second = await handleModelsRequest(request());

    expect(second.headers.get('ETag')).toBe(first.headers.get('ETag'));
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    stringifySpy.mockRestore();
  });

  test('misses the serialized cache when the catalog snapshot changes with the same Enkrypt snapshot', async () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const snapshot = { 'public/model': { score: 1 } };
    mockedGetEnkryptBenchmarks.mockResolvedValue(snapshot as never);
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({ data: [makeModel('public/model')] });
    const first = await handleModelsRequest(request());

    mockedGetEnhancedOpenRouterModels.mockResolvedValue({ data: [makeModel('public/new-model')] });
    const second = await handleModelsRequest(request());

    expect(second.headers.get('ETag')).not.toBe(first.headers.get('ETag'));
    await expect(second.json()).resolves.toEqual({ data: [makeModel('public/new-model')] });
    expect(stringifySpy).toHaveBeenCalledTimes(2);
    stringifySpy.mockRestore();
  });

  test('misses the serialized cache when auto-routing state changes with the same catalog snapshot', async () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const autoModel = makeModel('kilo-auto/efficient');
    const firstTarget = makeModel('google/gemini-2.5-flash');
    const secondTarget = makeModel('openai/gpt-5.4-mini');
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({
      data: [autoModel, firstTarget, secondTarget],
    });
    mockedGetCachedRoutingTable.mockResolvedValue({
      routes: { 'implementation/code_generation': [{ model: firstTarget.id }] },
    } as never);
    const first = await handleModelsRequest(request());

    mockedGetCachedRoutingTable.mockResolvedValue({
      routes: { 'implementation/code_generation': [{ model: secondTarget.id }] },
    } as never);
    const second = await handleModelsRequest(request());

    expect(second.headers.get('ETag')).not.toBe(first.headers.get('ETag'));
    await expect(second.json()).resolves.toEqual({
      data: [
        { ...autoModel, autoRouting: { models: [secondTarget.id] } },
        firstTarget,
        secondTarget,
      ],
    });
    expect(stringifySpy).toHaveBeenCalledTimes(2);
    stringifySpy.mockRestore();
  });

  test('re-serializes when Enkrypt freshness crosses a boundary for the same snapshot', async () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    let now = Date.parse('2026-08-27T00:00:00.000Z');
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const ingestedAt = new Date(now - ENKRYPT_STALE_AFTER_MS + 10_000).toISOString();
    mockedGetEnkryptBenchmarks.mockResolvedValue(makeEnkryptSnapshot(now, ingestedAt) as never);

    const fresh = await handleModelsRequest(request());
    expect((await fresh.json()).data[0]?.enkrypt?.freshness).toBe('fresh');
    // The first parse compiles the benchmark schema, which also uses
    // JSON.stringify; count only the catalog serializations after warm-up.
    stringifySpy.mockClear();

    now += 10_000;
    const stale = await handleModelsRequest(request());
    expect(stale.headers.get('ETag')).not.toBe(fresh.headers.get('ETag'));
    expect((await stale.json()).data[0]?.enkrypt?.freshness).toBe('stale');
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    stringifySpy.mockClear();

    now += 1_000;
    const stillStale = await handleModelsRequest(request());
    expect(stillStale.headers.get('ETag')).toBe(stale.headers.get('ETag'));
    expect(stringifySpy).not.toHaveBeenCalled();
    nowSpy.mockRestore();
    stringifySpy.mockRestore();
  });

  test('withholds cached Enkrypt annotations when the snapshot expires', async () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    let now = Date.parse('2026-08-27T00:00:00.000Z');
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockedGetEnkryptBenchmarks.mockResolvedValue(
      makeEnkryptSnapshot(now, new Date(now).toISOString()) as never
    );

    now += 290_000;
    const annotated = await handleModelsRequest(request());
    expect((await annotated.json()).data[0]?.enkrypt).toBeDefined();
    // Ignore the benchmark schema's one-time compilation serialization.
    stringifySpy.mockClear();

    now += 10_000;
    const expired = await handleModelsRequest(request());
    expect(expired.headers.get('ETag')).not.toBe(annotated.headers.get('ETag'));
    expect((await expired.json()).data[0]?.enkrypt).toBeUndefined();
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    nowSpy.mockRestore();
    stringifySpy.mockRestore();
  });

  test('returns 304 for a matching If-None-Match and keeps the public headers', async () => {
    const initial = await handleModelsRequest(request());
    const etag = initial.headers.get('ETag') ?? '';
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

    for (const ifNoneMatch of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
      const response = await handleModelsRequest(request({ 'If-None-Match': ifNoneMatch }));

      expect(response.status).toBe(304);
      expect(await response.text()).toBe('');
      expect(response.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
      expect(response.headers.get('Vary')).toBe('Authorization, x-vercel-ip-country');
      expect(response.headers.get('ETag')).toBe(etag);
    }
  });

  test('HEAD returns the GET status and headers with an empty body', async () => {
    const get = await handleModelsRequest(request());
    const head = await handleModelsRequest(request(undefined, 'HEAD'));

    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('ETag')).toBe(get.headers.get('ETag'));
    expect(head.headers.get('Content-Type')).toBe(get.headers.get('Content-Type'));
    expect(head.headers.get('Content-Length')).toBe(get.headers.get('Content-Length'));
    expect(head.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(head.headers.get('Vary')).toBe('Authorization, x-vercel-ip-country');
  });

  test('keeps responses private when a non-anonymous Authorization header is sent', async () => {
    const response = await handleModelsRequest(request({ Authorization: 'Bearer some-token' }));

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('Vary')).toBeNull();
  });

  test('starts every personal catalog read in one parallel pass', async () => {
    const auth = {
      user: { id: 'user-id' },
      organizationId: null,
      authFailedResponse: null,
    };
    mockedGetUserFromAuth.mockResolvedValue(auth as never);
    const catalog = Promise.withResolvers<{ data: OpenRouterCatalogModel[] }>();
    mockedGetEnhancedOpenRouterModels.mockImplementationOnce(() => catalog.promise);
    mockedAddUserByokAvailability.mockImplementation(async (models: OpenRouterCatalogModel[]) =>
      models.map(model => ({ ...model, hasUserByokAvailable: false as const }))
    );
    const pending = handleModelsRequest(request());

    for (
      let i = 0;
      i < 20 && mockedPrepareClaudeBillingByokEligibility.mock.calls.length === 0;
      i++
    ) {
      await Promise.resolve();
    }
    expect(mockedGetEnhancedOpenRouterModels).toHaveBeenCalledTimes(1);
    expect(mockedGetEnabledByokProviders).toHaveBeenCalledTimes(1);
    expect(mockedListUsableCustomRouters).toHaveBeenCalledTimes(1);
    expect(mockedPrepareOpenAiChatGptByokEligibility).toHaveBeenCalledTimes(1);
    expect(mockedPrepareClaudeBillingByokEligibility).toHaveBeenCalledTimes(1);

    catalog.resolve({ data: [makeModel('public/model')] });
    await expect(pending).resolves.toMatchObject({ status: 200 });
  });

  test('starts the personal Enkrypt snapshot before the catalog read resolves', async () => {
    const catalog = Promise.withResolvers<{ data: OpenRouterCatalogModel[] }>();
    mockedGetEnhancedOpenRouterModels.mockImplementationOnce(() => catalog.promise);
    mockedAddUserByokAvailability.mockImplementation(async (models: OpenRouterCatalogModel[]) =>
      models.map(model => ({ ...model, hasUserByokAvailable: false as const }))
    );

    const pending = getPersonalModelList({ user: { id: 'user-id' }, countryCode: null });

    for (let i = 0; i < 20 && mockedGetEnhancedOpenRouterModels.mock.calls.length === 0; i++) {
      await Promise.resolve();
    }
    expect(mockedGetEnkryptBenchmarks).toHaveBeenCalledTimes(1);

    catalog.resolve({ data: [makeModel('public/model')] });
    await expect(pending).resolves.toMatchObject({ data: expect.any(Array) });
  });

  test.each(['public', 'personal', 'organization'] as const)(
    'starts the Enkrypt snapshot before the %s catalog read resolves',
    async kind => {
      const catalog = Promise.withResolvers<{ data: OpenRouterCatalogModel[] }>();
      const catalogStarted = Promise.withResolvers<void>();
      if (kind === 'organization') {
        mockedGetUserFromAuth.mockResolvedValue({
          user: { id: 'user-id' },
          organizationId: 'org-1',
          authFailedResponse: null,
        } as never);
        mockedGetAvailableModelsForOrganization.mockImplementationOnce(() => {
          catalogStarted.resolve();
          return catalog.promise as never;
        });
      } else {
        if (kind === 'personal') {
          mockedGetUserFromAuth.mockResolvedValue({
            user: { id: 'user-id' },
            organizationId: null,
            authFailedResponse: null,
          } as never);
          mockedAddUserByokAvailability.mockImplementation(
            async (models: OpenRouterCatalogModel[]) =>
              models.map(model => ({ ...model, hasUserByokAvailable: false as const }))
          );
        }
        mockedGetEnhancedOpenRouterModels.mockImplementationOnce(() => {
          catalogStarted.resolve();
          return catalog.promise;
        });
      }

      const pending = handleModelsRequest(request());
      await catalogStarted.promise;
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(mockedGetEnkryptBenchmarks).toHaveBeenCalledTimes(1);

      catalog.resolve({ data: [makeModel('public/model')] });
      await expect(pending).resolves.toMatchObject({ status: 200 });
    }
  );

  test('returns the passthrough catalog after the Enkrypt snapshot fails later', async () => {
    const passthrough = { data: { unexpected: true } };
    const enkrypt = Promise.withResolvers<null>();
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: null,
      authFailedResponse: null,
    } as never);
    mockedGetEnhancedOpenRouterModels.mockResolvedValue(passthrough as never);
    mockedGetEnkryptBenchmarks.mockImplementationOnce(() => enkrypt.promise);

    const response = await handleModelsRequest(request());
    enkrypt.reject(new Error('snapshot unavailable'));
    await new Promise(resolve => setImmediate(resolve));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(passthrough);
    expect(mockedPublishEnkryptModels).not.toHaveBeenCalled();
  });

  test('starts the personal direct BYOK helpers as soon as keys settle, without waiting on custom routers', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: null,
      authFailedResponse: null,
    } as never);
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({ data: [makeModel('public/model')] });
    mockedGetEnabledByokProviders.mockResolvedValue([
      { providerId: 'anthropic', serveCatalogModels: false },
    ]);
    mockedAddUserByokAvailability.mockImplementation(async (models: OpenRouterCatalogModel[]) =>
      models.map(model => ({ ...model, hasUserByokAvailable: false as const }))
    );
    const routers = Promise.withResolvers<never[]>();
    mockedListUsableCustomRouters.mockImplementationOnce(() => routers.promise);

    const pending = handleModelsRequest(request());

    for (let i = 0; i < 20 && mockedGetDirectByokModels.mock.calls.length === 0; i++) {
      await Promise.resolve();
    }
    expect(mockedGetDirectByokModels).toHaveBeenCalledWith([
      { providerId: 'anthropic', serveCatalogModels: false },
    ]);
    expect(mockedGetDirectByokCatalogServingForKeys).toHaveBeenCalledTimes(1);

    routers.resolve([]);
    await expect(pending).resolves.toMatchObject({ status: 200 });
  });

  test('caches the unpersonalized signed-in baseline body privately and skips Enkrypt publication on hits', async () => {
    invalidateCatalogResponseCache();
    const model = makeModel('public/model');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: null,
      authFailedResponse: null,
    } as never);
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({ data: [model] });
    mockedAddUserByokAvailability.mockImplementation(async (models: OpenRouterCatalogModel[]) =>
      models.map(entry => ({ ...entry, hasUserByokAvailable: false as const }))
    );
    mockedPrepareOpenAiChatGptByokEligibility.mockResolvedValue({ kind: 'inactive' });
    mockedPrepareClaudeBillingByokEligibility.mockResolvedValue({ kind: 'inactive' });
    const stringifySpy = jest.spyOn(JSON, 'stringify');

    const first = await handleModelsRequest(request());
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('private, no-store');
    expect(first.headers.get('Vary')).toBeNull();
    expect(first.headers.get('ETag')).toBeNull();
    await expect(first.json()).resolves.toEqual({
      data: [{ ...model, hasUserByokAvailable: false }],
    });
    const length = first.headers.get('Content-Length');
    expect(length).toBeTruthy();
    expect(mockedPublishEnkryptModels).toHaveBeenCalledTimes(1);
    expect(stringifySpy).toHaveBeenCalledTimes(1);

    mockedPublishEnkryptModels.mockClear();
    stringifySpy.mockClear();
    const second = await handleModelsRequest(request());
    expect(second.status).toBe(200);
    expect(second.headers.get('Cache-Control')).toBe('private, no-store');
    expect(second.headers.get('Vary')).toBeNull();
    expect(second.headers.get('ETag')).toBeNull();
    expect(second.headers.get('Content-Length')).toBe(length);
    await expect(second.json()).resolves.toEqual({
      data: [{ ...model, hasUserByokAvailable: false }],
    });
    expect(mockedPublishEnkryptModels).not.toHaveBeenCalled();
    expect(stringifySpy).not.toHaveBeenCalled();

    const conditional = await handleModelsRequest(request({ 'If-None-Match': '*' }));
    expect(conditional.status).toBe(200);
    expect(mockedPublishEnkryptModels).not.toHaveBeenCalled();
    expect(stringifySpy).not.toHaveBeenCalled();

    const head = await handleModelsRequest(request(undefined, 'HEAD'));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('Content-Length')).toBe(length);
    expect(head.headers.get('Content-Type')).toBe('application/json');
    expect(mockedPublishEnkryptModels).not.toHaveBeenCalled();
    expect(stringifySpy).not.toHaveBeenCalled();

    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      organizationId: null,
      authFailedResponse: null,
    } as never);
    mockedPublishEnkryptModels.mockClear();
    stringifySpy.mockClear();
    const anonymous = await handleModelsRequest(request());
    expect(anonymous.status).toBe(200);
    await expect(anonymous.json()).resolves.toEqual({ data: [model] });
    expect(stringifySpy).toHaveBeenCalledTimes(1);

    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: null,
      authFailedResponse: null,
    } as never);
    mockedPublishEnkryptModels.mockClear();
    stringifySpy.mockClear();
    const stillCached = await handleModelsRequest(request());
    await expect(stillCached.json()).resolves.toEqual({
      data: [{ ...model, hasUserByokAvailable: false }],
    });
    expect(mockedPublishEnkryptModels).not.toHaveBeenCalled();
    expect(stringifySpy).not.toHaveBeenCalled();
    stringifySpy.mockRestore();
  });

  test('keeps personalized signed-in responses uncacheable', async () => {
    const model = makeModel('public/model');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: null,
      authFailedResponse: null,
    } as never);
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({ data: [model] });
    mockedGetEnabledByokProviders.mockResolvedValue([
      { providerId: 'anthropic', serveCatalogModels: false },
    ]);
    mockedAddUserByokAvailability.mockImplementation(async (models: OpenRouterCatalogModel[]) =>
      models.map(entry => ({ ...entry, hasUserByokAvailable: false as const }))
    );
    mockedPrepareOpenAiChatGptByokEligibility.mockResolvedValue({ kind: 'inactive' });
    mockedPrepareClaudeBillingByokEligibility.mockResolvedValue({ kind: 'inactive' });
    const stringifySpy = jest.spyOn(JSON, 'stringify');

    await handleModelsRequest(request());
    const second = await handleModelsRequest(request());

    expect(second.status).toBe(200);
    expect(second.headers.get('Cache-Control')).toBe('private, no-store');
    expect(second.headers.get('ETag')).toBeNull();
    expect(stringifySpy).toHaveBeenCalledTimes(2);
    expect(mockedPublishEnkryptModels).toHaveBeenCalledTimes(2);
    stringifySpy.mockRestore();
  });

  test('bypasses private baseline cache when custom router lookup fails', async () => {
    const model = makeModel('public/model');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: null,
      authFailedResponse: null,
    } as never);
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({ data: [model] });
    mockedGetEnabledByokProviders.mockResolvedValue([]);
    mockedAddUserByokAvailability.mockImplementation(async (models: OpenRouterCatalogModel[]) =>
      models.map(entry => ({ ...entry, hasUserByokAvailable: false as const }))
    );
    mockedPrepareOpenAiChatGptByokEligibility.mockResolvedValue({ kind: 'inactive' });
    mockedPrepareClaudeBillingByokEligibility.mockResolvedValue({ kind: 'inactive' });
    mockedListUsableCustomRouters.mockRejectedValue(new Error('router db unavailable'));
    const stringifySpy = jest.spyOn(JSON, 'stringify');

    const first = await handleModelsRequest(request());
    const second = await handleModelsRequest(request());

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.headers.get('Cache-Control')).toBe('private, no-store');
    expect(second.headers.get('ETag')).toBeNull();
    await expect(second.json()).resolves.toEqual({
      data: [{ ...model, hasUserByokAvailable: false }],
    });
    expect(stringifySpy).toHaveBeenCalledTimes(2);
    expect(mockedPublishEnkryptModels).toHaveBeenCalledTimes(2);
    stringifySpy.mockRestore();
  });

  test('returns passthrough catalog immediately without failing on rejected auxiliary personal reads', async () => {
    const passthrough = { data: { unexpected: true } };
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: null,
      authFailedResponse: null,
    } as never);
    mockedGetEnhancedOpenRouterModels.mockResolvedValue(passthrough as never);
    mockedGetEnabledByokProviders.mockRejectedValue(new Error('byok db down'));
    mockedPrepareOpenAiChatGptByokEligibility.mockReturnValue(new Promise(() => undefined));
    mockedPrepareClaudeBillingByokEligibility.mockReturnValue(new Promise(() => undefined));

    const res = await handleModelsRequest(request());

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(passthrough);
    expect(mockedPublishEnkryptModels).not.toHaveBeenCalled();
  });
});
