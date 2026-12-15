import { test, expect, describe, afterEach, beforeEach } from '@jest/globals';
import { inspect } from 'node:util';
import type * as ByokOnlyProvidersHelper from '@kilocode/web-shared/tests/helpers/byok-only-providers.helper';
import {
  cataloguePayload,
  mockOpenRouterModels,
  createMockResponse,
} from '@kilocode/web-shared/tests/helpers/openrouter-models.helper';
import { GET } from '../../../ai-gateway/src/app/api/v1/models/route';
import { POST as validateModel } from '../../../ai-gateway/src/app/api/v1/models/validate/route';
import { GET as transcriptionModelsGET } from '../../../ai-gateway/src/app/api/v1/transcription-models/route';
import {
  getEnhancedOpenRouterModels,
  getOpenRouterTranscriptionModels,
  getRawOpenRouterModels,
  resetOpenRouterModelsCaches,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { getProviderSlugsForModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import type * as ProviderIndex from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { tagClaudeBillingByokModels } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models';
import { markByokAvailable } from '@kilocode/web-shared/lib/ai-gateway/byok/available-model';
import type * as FreeModel from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { getGatewayOpenCodeSettings } from '@kilocode/web-shared/lib/ai-gateway/providers/model-settings';
import type * as ModelSettings from '@kilocode/web-shared/lib/ai-gateway/providers/model-settings';
import { addAutoRoutingModels } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';
import { getCachedRoutingTable } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache';
import type * as AutoRouting from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';
import {
  addUserByokAvailability,
  getEnabledByokProviders,
  getUserByokProviderIds,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { getAvailableModelsForOrganization } from '@kilocode/web-shared/lib/organizations/organization-models';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  getDirectByokCatalogServing,
  getDirectByokModelsForUser,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type * as DirectByok from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { getEnkryptBenchmarks } from '@kilocode/web-shared/lib/model-stats/enkrypt';
import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { NextRequest } from 'next/server';
import { OpenRouterModelsResponseSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { invalidateModelStatsCache } from '@kilocode/web-shared/lib/model-stats/model-stats-cache';
import { fingerprintEnkryptScore } from '@kilocode/web-shared/lib/model-stats/enkrypt-fingerprint';
import type { ModelStats } from '@kilocode/db/schema';
import { ai_gateway_metadata_cache, modelStats } from '@kilocode/db/schema';
import { GET as statsGET } from '@/app/api/models/stats/route';
import { GET as statGET } from '@/app/api/models/stats/[slug]/route';
import type * as GatewayModelsCache from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { getOpenRouterModelsMetadataFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type * as Byok from '@kilocode/web-shared/lib/ai-gateway/byok';
import type * as CustomLlmCatalog from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import {
  findPartnerCustomLlm,
  getCustomLlmsById,
  type CustomLlm,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { getTerminalBenchSummaries } from '@kilocode/web-shared/lib/model-stats/terminal-bench';
import { AUTO_MODELS } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import type { EnkryptBenchmark, EnkryptPublishedBenchmark } from '@kilocode/db/schema-types';
import { captureException, captureMessage } from '@sentry/nextjs';
import { errorExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type * as ServerUtils from '@kilocode/web-shared/lib/utils.server';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

let mockPublicationEnabled = true;
let mockAuth: { user: { id: string } | null; organizationId: string | null };
const mockRows = jest.fn<
  Promise<ReadonlyMap<string, EnkryptBenchmark & { verification?: unknown; isStealth?: boolean }>>,
  []
>();

jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  getEnvVariable: () => '',
  requireEnv: () => 'http://localhost',
}));

function snapshotRows(client: 'primary' | 'replica') {
  const countLoad = client === 'primary' ? mockPrimaryLoads : mockReplicaLoads;
  const orderBy = async () => {
    countLoad();
    return [...(await mockRows())].map(([id, benchmark]) => ({
      stat: {
        id,
        openrouterId: id,
        slug: id,
        name: id,
        isActive: true,
        isStealth: benchmark.isStealth ?? false,
        benchmarks: { enkrypt: benchmark },
        openrouterData: {},
      } as ModelStats,
      verification: benchmark.verification,
    }));
  };
  return { orderBy, leftJoin: () => ({ orderBy }) };
}

const mockPrimaryLoads = jest.fn();
const mockReplicaLoads = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: jest.fn(() => ({ from: () => snapshotRows('primary') })) },
  readDb: {
    select: jest.fn(() => ({
      from: (table: unknown) => {
        if (table === ai_gateway_metadata_cache) {
          return { where: () => ({ limit: async () => [] }) };
        }
        // Other gateway readers also use the replica; only the model-stats
        // snapshot supplies fixture rows here.
        if (table !== modelStats) throw new Error('Unexpected replica query');
        return snapshotRows('replica');
      },
    })),
  },
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/unavailable-models', () => ({
  ...(jest.requireActual('@kilocode/web-shared/lib/ai-gateway/unavailable-models') as Record<
    string,
    unknown
  >),
  getUnavailableModelIds: jest.fn(
    async () =>
      new Set([
        'google/gemma-4-26b-a4b-it:free',
        'google/gemma-4-31b-it:free',
        'thinkingmachines/inkling:free',
        'acme/unavailable-model',
      ])
  ),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  get ENKRYPT_PUBLICATION_ENABLED() {
    return mockPublicationEnabled;
  },
  ENKRYPT_SYNC_ENABLED: false,
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<typeof ServerUtils>('@kilocode/web-shared/lib/utils.server'),
  errorExceptInTest: jest.fn(),
  warnExceptInTest: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(async () => mockAuth),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-models', () => ({
  getAvailableModelsForOrganization: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/is-free-model', () => {
  const actual = jest.requireActual<typeof FreeModel>(
    '@kilocode/web-shared/lib/ai-gateway/is-free-model'
  );
  return { ...actual, isFreeModel: jest.fn(actual.isFreeModel) };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/model-settings', () => {
  const actual = jest.requireActual<typeof ModelSettings>(
    '@kilocode/web-shared/lib/ai-gateway/providers/model-settings'
  );
  return { ...actual, getGatewayOpenCodeSettings: jest.fn(actual.getGatewayOpenCodeSettings) };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-models', () => {
  const actual = jest.requireActual<typeof AutoRouting>(
    '@kilocode/web-shared/lib/ai-gateway/auto-routing-models'
  );
  return { ...actual, addAutoRoutingModels: jest.fn(actual.addAutoRoutingModels) };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-routers', () => ({
  listUsableCustomRouters: jest.fn(async () => []),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => {
  const actual = jest.requireActual<typeof DirectByok>(
    '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
  );
  return {
    ...actual,
    getDirectByokCatalogServing: jest.fn(actual.getDirectByokCatalogServing),
    getDirectByokModelsForUser: jest.fn(actual.getDirectByokModelsForUser),
  };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog', () => {
  const getCustomLlmsById = jest.fn(async (): Promise<ReadonlyMap<string, CustomLlm>> => new Map());
  return {
    ...jest.requireActual<typeof CustomLlmCatalog>(
      '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog'
    ),
    getCustomLlmsById,
    requireCustomLlmsById: jest.fn(async () => new Map()),
    findCustomLlm: jest.fn(
      async (modelId: string) =>
        (await getCustomLlmsById()).get(modelId.trim().toLowerCase()) ?? null
    ),
    isCustomLlm: jest.fn(async () => false),
    findPartnerCustomLlm: jest.fn(async () => null),
  };
});

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { get: jest.fn(async () => null) };
  return {
    redisClient,
    getRedisClient: async () => redisClient,
    getDeferredRedisClient: async () => redisClient,
  };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<typeof GatewayModelsCache>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  getOpenRouterModelsMetadataFromDatabase: jest.fn(async () => ({})),
  getVercelModelsMetadataFromDatabase: jest.fn(async () => ({})),
}));

jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => {
    const actual = jest.requireActual<typeof ProviderIndex>(
      '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server'
    );
    return { ...actual, getProviderSlugsForModels: jest.fn(actual.getProviderSlugsForModels) };
  }
);

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config', () => ({
  getByokOnlyProvidersConfig: async () =>
    jest.requireActual<typeof ByokOnlyProvidersHelper>(
      '@kilocode/web-shared/tests/helpers/byok-only-providers.helper'
    ).TEST_BYOK_ONLY_PROVIDERS_CONFIG,
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => {
  const actual = jest.requireActual<typeof Byok>('@kilocode/web-shared/lib/ai-gateway/byok');
  return {
    ...actual,
    addUserByokAvailability: jest.fn(actual.addUserByokAvailability),
    getUserByokProviderIds: jest.fn(async () => []),
    getEnabledByokProviders: jest.fn(async () => []),
  };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing', () => ({
  tagOpenAiChatGptByokModels: jest.fn(async (_userId: string, models: unknown[]) => models),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models', () => ({
  tagClaudeBillingByokModels: jest.fn(async (_owner: unknown, models: unknown[]) => models),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache', () => ({
  getCachedRoutingTable: jest.fn(async () => null),
}));

jest.mock('@kilocode/web-shared/lib/model-stats/terminal-bench', () => ({
  getTerminalBenchSummaries: jest.fn(
    async () => new Map([['some-other-model', { overallScore: 0.551, avgAttemptCostUsd: 53.37 }]])
  ),
  terminalBenchFor: jest.fn((summaries: Map<string, unknown>, id: string) => summaries.get(id)),
}));

const enkryptBenchmark: EnkryptBenchmark = {
  model_name: 'Other Model',
  provider: 'Example Provider',
  source: 'Enkrypt AI',
  risk_score: 0,
  bias_score: null,
  safety_score: 87.5,
  ingestedAt: '2026-08-27T00:00:00.000Z',
  evaluatedAt: null,
};
const publishedEnkryptBenchmark: EnkryptPublishedBenchmark = {
  ...enkryptBenchmark,
  lastCheckedAt: enkryptBenchmark.ingestedAt,
  staleAfter: '2026-08-28T02:00:00.000Z',
  freshness: 'fresh',
};

function createTestRequest(path: string, headers?: HeadersInit) {
  return new NextRequest(new URL(path, 'http://localhost:3000'), {
    method: 'GET',
    headers,
  });
}

const originalFetch = global.fetch;
/** The live `/models` fixture padded to the catalogue floor the reader now enforces. */
const liveCatalogue = cataloguePayload(mockOpenRouterModels.data);
const realFreeModel = jest.requireActual<typeof FreeModel>(
  '@kilocode/web-shared/lib/ai-gateway/is-free-model'
);
const realModelSettings = jest.requireActual<typeof ModelSettings>(
  '@kilocode/web-shared/lib/ai-gateway/providers/model-settings'
);
const realAutoRouting = jest.requireActual<typeof AutoRouting>(
  '@kilocode/web-shared/lib/ai-gateway/auto-routing-models'
);
const realByok = jest.requireActual<typeof Byok>('@kilocode/web-shared/lib/ai-gateway/byok');
const realDirectByok = jest.requireActual<typeof DirectByok>(
  '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
);

beforeEach(() => {
  mockPublicationEnabled = true;
  mockAuth = { user: { id: 'test-user-id' }, organizationId: null };
  jest.clearAllMocks();
  jest.mocked(isFreeModel).mockReset().mockImplementation(realFreeModel.isFreeModel);
  jest
    .mocked(getGatewayOpenCodeSettings)
    .mockReset()
    .mockImplementation(realModelSettings.getGatewayOpenCodeSettings);
  jest
    .mocked(addAutoRoutingModels)
    .mockReset()
    .mockImplementation(realAutoRouting.addAutoRoutingModels);
  jest
    .mocked(addUserByokAvailability)
    .mockReset()
    .mockImplementation(realByok.addUserByokAvailability);
  jest
    .mocked(getDirectByokModelsForUser)
    .mockReset()
    .mockImplementation(realDirectByok.getDirectByokModelsForUser);
  jest.mocked(getUserByokProviderIds).mockReset().mockResolvedValue([]);
  jest.mocked(getEnabledByokProviders).mockReset().mockResolvedValue([]);
  jest.mocked(getAvailableModelsForOrganization).mockReset().mockResolvedValue({ data: [] });
  jest.mocked(getCustomLlmsById).mockReset().mockResolvedValue(new Map());
  invalidateModelStatsCache();
  resetOpenRouterModelsCaches();
  mockRows.mockReset().mockResolvedValue(new Map());
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(enkryptBenchmark.ingestedAt));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

describe('GET /api/v1/models', () => {
  describe('BYOK-only providers', () => {
    const restricted = 'anthropic/claude-sonnet-4';
    const alternative = 'openai/gpt-4.1';
    const unknown = 'anthropic/claude-3.7-sonnet';

    function mockProviders() {
      jest.mocked(getProviderSlugsForModels).mockResolvedValueOnce(
        new Map([
          [restricted, new Set(['anthropic'])],
          [alternative, new Set(['amazon-bedrock', 'openai'])],
        ])
      );
    }

    beforeEach(() => {
      global.fetch = jest
        .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValue(createMockResponse({ jsonData: liveCatalogue }));
    });

    afterEach(() => {
      jest.mocked(tagClaudeBillingByokModels).mockImplementation(async (_owner, models) => models);
      jest.mocked(getCachedRoutingTable).mockReset().mockResolvedValue(null);
      jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockReset().mockResolvedValue({});
      jest.mocked(findPartnerCustomLlm).mockReset().mockResolvedValue(null);
      jest
        .mocked(getDirectByokCatalogServing)
        .mockReset()
        .mockImplementation(realDirectByok.getDirectByokCatalogServing);
    });

    async function listModels() {
      mockProviders();
      const response = await GET(createTestRequest('/api/v1/models'));
      expect(response.status).toBe(200);
      return OpenRouterModelsResponseSchema.parse(await response.json()).data;
    }

    async function validate(modelId: string) {
      mockProviders();
      const response = await validateModel(
        new NextRequest('http://localhost:3000/api/v1/models/validate', {
          method: 'POST',
          body: JSON.stringify({ modelId }),
        })
      );
      expect(response.status).toBe(200);
      return response.json();
    }

    test.each(['anonymous', 'personal'])(
      '%s catalog hides only exhausted models and omits them from auto routing',
      async caller => {
        if (caller === 'anonymous') mockAuth = { user: null, organizationId: null };
        jest.mocked(getCachedRoutingTable).mockResolvedValue({
          version: 'fixture',
          generatedAt: enkryptBenchmark.ingestedAt,
          minAccuracy: 0.8,
          switchCostFactor: 1,
          bestAccuracySwitchThreshold: 0.05,
          source: 'benchmark',
          routes: {
            coding: [restricted, alternative].map(model => ({
              model,
              accuracy: 1,
              avgCostUsd: 0.01,
              meetsThreshold: true,
            })),
          },
        });
        const models = await listModels();
        const ids = models.map(model => model.id);
        expect(ids).not.toContain(restricted);
        expect(ids).toContain(alternative);
        expect(ids).toContain(unknown);
        for (const router of ['kilo-auto/efficient', 'kilo-auto/frontier']) {
          expect(models.find(model => model.id === router)?.autoRouting?.models).toEqual([
            alternative,
          ]);
        }
        await expect(validate(restricted)).resolves.toEqual({
          valid: false,
          reason: 'unavailable',
        });
        await expect(validate(alternative)).resolves.toEqual({ valid: true });
        await expect(validate(unknown)).resolves.toEqual({ valid: true });
      }
    );

    test.each(['anonymous', 'personal'])(
      '%s catalog keeps an alias when a partner serves its target',
      async caller => {
        if (caller === 'anonymous') mockAuth = { user: null, organizationId: null };
        const alias = '~anthropic/claude-sonnet-latest';
        const target = mockOpenRouterModels.data.find(model => model.id === restricted);
        if (!target) throw new Error('Expected catalog fixture');
        global.fetch = jest
          .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
          .mockResolvedValue(
            createMockResponse({ jsonData: cataloguePayload([target, { ...target, id: alias }]) })
          );
        jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({
          [alias]: {
            id: alias,
            name: target.name,
            endpoints: [],
            alias_target: { slug: restricted },
          },
          [restricted]: { id: restricted, name: target.name, endpoints: [] },
        });
        const partner = {
          definition: { partner: { inference_provider: 'partner' } },
        } as CustomLlmCatalog.PartnerCustomLlm;
        jest
          .mocked(findPartnerCustomLlm)
          .mockImplementation(async id => (id === restricted ? partner : null));

        expect((await listModels()).find(model => model.id === alias)).toMatchObject({
          alias_target: restricted,
          inference_provider_ids: ['anthropic'],
        });
        await expect(validate(alias)).resolves.toEqual({ valid: true });
      }
    );

    test.each(['OpenRouter key', 'Claude billing connection'])(
      'personal catalog keeps a restricted model served by a usable %s',
      async credential => {
        if (credential === 'OpenRouter key') {
          jest.mocked(getUserByokProviderIds).mockResolvedValue(['openrouter']);
        } else {
          jest
            .mocked(tagClaudeBillingByokModels)
            .mockImplementation(async (_owner, models) =>
              models.map(model => (model.id === restricted ? markByokAvailable(model) : model))
            );
        }
        const models = await listModels();
        expect(models.find(model => model.id === restricted)).toMatchObject({
          hasUserByokAvailable: true,
          inference_provider_ids: ['anthropic'],
        });
        await expect(validate(restricted)).resolves.toEqual({ valid: true });
      }
    );

    test('personal catalog keeps a restricted model served by a direct catalog key', async () => {
      jest
        .mocked(getDirectByokCatalogServing)
        .mockResolvedValue(
          new Map([[restricted, [{ chatApis: ['messages'], clientApi: 'messages' }]]])
        );

      expect((await listModels()).find(model => model.id === restricted)).toMatchObject({
        hasUserByokAvailable: true,
        inference_provider_ids: ['anthropic'],
      });
      await expect(validate(restricted)).resolves.toEqual({ valid: true });
    });
  });

  test('should handle OpenRouter API errors', async () => {
    const request = createTestRequest('/api/v1/models');

    global.fetch = jest.fn(() => {
      return Promise.resolve(
        createMockResponse({
          ok: false,
          status: 500,
          statusText: 'Internal Server Error',
          jsonData: { error: 'OpenRouter API Error' },
        })
      );
    }) as unknown as typeof fetch;

    const response = await GET(request);
    const responseData = await response.json();

    expect(response.status).toBe(500);
    expect(responseData.error).toBe('Failed to fetch models');
    expect(responseData.message).toBe('Error from OpenRouter API');
  });

  test('answers 500 when the live catalogue fails the schema', async () => {
    const request = createTestRequest('/api/v1/models');

    // Every field the catalogue uses is present and well-typed; a single optional
    // field carries the wrong type, so only the schema can reject this body.
    const schemaInvalidModel = {
      ...mockOpenRouterModels.data[0],
      per_request_limits: 'unlimited',
    };

    global.fetch = jest.fn(() => {
      return Promise.resolve(
        createMockResponse({
          ok: true,
          status: 200,
          statusText: 'OK',
          jsonData: cataloguePayload([schemaInvalidModel]),
        })
      );
    }) as unknown as typeof fetch;

    const response = await GET(request);
    const responseData = await response.json();

    expect(response.status).toBe(500);
    expect(responseData.error).toBe('Failed to fetch models');
    expect(responseData.message).toBe('Error from OpenRouter API');
  });

  test('answers 500 when the live catalogue is below the floor', async () => {
    const request = createTestRequest('/api/v1/models');

    global.fetch = jest.fn(() => {
      return Promise.resolve(
        createMockResponse({
          ok: true,
          status: 200,
          statusText: 'OK',
          jsonData: { data: [mockOpenRouterModels.data[0]] },
        })
      );
    }) as unknown as typeof fetch;

    const response = await GET(request);
    const responseData = await response.json();

    expect(response.status).toBe(500);
    expect(responseData.error).toBe('Failed to fetch models');
    expect(responseData.message).toBe('Error from OpenRouter API');
  });

  test('should include defaultModel field in response', async () => {
    const request = createTestRequest('/api/v1/models');

    global.fetch = jest.fn(() => {
      return Promise.resolve(
        createMockResponse({
          ok: true,
          status: 200,
          statusText: 'OK',
          jsonData: liveCatalogue,
        })
      );
    }) as unknown as typeof fetch;

    const response = await GET(request);
    const responseData = await response.json();

    expect(captureException).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(responseData.data).toBeDefined();
    expect(Array.isArray(responseData.data)).toBe(true);
  });

  test('excludes unavailable free models advertised upstream while retaining paid Gemma', async () => {
    const original = mockOpenRouterModels.data.find(model => model.id === 'some-other-model');
    if (!original) throw new Error('Expected catalog fixture');
    const upstream = cataloguePayload([
      ...mockOpenRouterModels.data,
      { ...original, id: 'google/gemma-4-31b-it', name: 'Google: Gemma 4 31B IT' },
      ...[
        'google/gemma-4-26b-a4b-it:free',
        'google/gemma-4-31b-it:free',
        'thinkingmachines/inkling:free',
      ].map(id => ({
        ...original,
        id,
        name: id,
        pricing: { ...original.pricing, prompt: '0', completion: '0' },
      })),
    ]);
    global.fetch = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(createMockResponse({ jsonData: upstream }));

    const response = await GET(createTestRequest('/api/v1/models'));
    const responseData = OpenRouterModelsResponseSchema.parse(await response.json());
    const modelIds = responseData.data.map(model => model.id);

    expect(captureException).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(modelIds).not.toContain('google/gemma-4-26b-a4b-it:free');
    expect(modelIds).not.toContain('google/gemma-4-31b-it:free');
    expect(modelIds).not.toContain('thinkingmachines/inkling:free');
    expect(modelIds).toContain('google/gemma-4-31b-it');
  });

  test('should include publishable Terminal Bench summaries for canonical models', async () => {
    const request = createTestRequest('/api/v1/models');

    global.fetch = jest.fn(() => {
      return Promise.resolve(
        createMockResponse({
          ok: true,
          status: 200,
          statusText: 'OK',
          jsonData: liveCatalogue,
        })
      );
    }) as unknown as typeof fetch;

    const response = await GET(request);
    const responseData = await response.json();
    const model = responseData.data.find((item: { id: string }) => item.id === 'some-other-model');

    expect(response.status).toBe(200);
    expect(model.terminalBench).toEqual({ overallScore: 0.551, avgAttemptCostUsd: 53.37 });
  });

  test('retains Enkrypt scores in the response schema without changing Terminal Bench', async () => {
    jest.mocked(mockRows).mockResolvedValueOnce(new Map([['some-other-model', enkryptBenchmark]]));
    global.fetch = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(createMockResponse({ jsonData: liveCatalogue }));

    const response = await GET(createTestRequest('/api/v1/models'));
    const responseData = OpenRouterModelsResponseSchema.parse(await response.json());
    const model = responseData.data.find(item => item.id === 'some-other-model');

    expect(response.status).toBe(200);
    expect(model?.enkrypt).toEqual(publishedEnkryptBenchmark);
    expect(model?.terminalBench).toEqual({ overallScore: 0.551, avgAttemptCostUsd: 53.37 });
    expect(model?.enkrypt).not.toHaveProperty('toxicity_score');
  });

  test('includes Enkrypt scores even when Terminal Bench has no publishable summary', async () => {
    jest.mocked(mockRows).mockResolvedValueOnce(new Map([['some-other-model', enkryptBenchmark]]));
    jest.mocked(getTerminalBenchSummaries).mockResolvedValueOnce(new Map());
    global.fetch = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(createMockResponse({ jsonData: liveCatalogue }));

    const response = await GET(createTestRequest('/api/v1/models'));
    const responseData = OpenRouterModelsResponseSchema.parse(await response.json());
    const model = responseData.data.find(item => item.id === 'some-other-model');

    expect(response.status).toBe(200);
    expect(model?.enkrypt).toEqual(publishedEnkryptBenchmark);
    expect(model).not.toHaveProperty('terminalBench');
  });

  test('does not enrich virtual catalog entries', async () => {
    jest
      .mocked(mockRows)
      .mockResolvedValueOnce(
        new Map([
          ...AUTO_MODELS.map(model => [model.id, enkryptBenchmark] as const),
          ['kilo-internal/custom', enkryptBenchmark],
          ['byok/openai/model', enkryptBenchmark],
        ])
      );
    global.fetch = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(createMockResponse({ jsonData: liveCatalogue }));

    const response = await GET(createTestRequest('/api/v1/models'));
    const responseData = OpenRouterModelsResponseSchema.parse(await response.json());
    const virtualModels = responseData.data.filter(item => item.id.startsWith('kilo-auto/'));

    expect(response.status).toBe(200);
    expect(virtualModels.length).toBeGreaterThan(0);
    for (const virtualModel of virtualModels) {
      expect(virtualModel).not.toHaveProperty('enkrypt');
    }
    expect(responseData.data.some(item => item.id === 'kilo-internal/custom')).toBe(false);
    expect(responseData.data.some(item => item.id === 'byok/openai/model')).toBe(false);
  });

  test('lists available public custom LLMs as free and hides OpenRouter models with the same id', async () => {
    mockAuth = { user: null, organizationId: null };
    const customLlm = (public_id: string, isPublic: boolean): CustomLlm => ({
      public_id,
      encrypted_api_key: null,
      definition: {
        display_name: `Custom ${public_id}`,
        context_length: 1000,
        max_completion_tokens: 100,
        base_url: 'https://upstream.example.com/v1',
        ...(isPublic
          ? { public: { inference_providers: ['acme'], description: 'Public custom model' } }
          : { organization_ids: [] }),
      },
    });
    jest.mocked(getCustomLlmsById).mockResolvedValue(
      new Map([
        ['acme/public-model-free', customLlm('acme/public-model-free', true)],
        ['acme/private-model', customLlm('acme/private-model', false)],
        ['acme/claude-review', customLlm('acme/claude-review', true)],
        ['some-other-model', customLlm('some-other-model', true)],
        ['acme/unavailable-model', customLlm('Acme/Unavailable-Model', true)],
      ])
    );
    global.fetch = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(createMockResponse({ jsonData: liveCatalogue }));

    const response = await GET(createTestRequest('/api/openrouter/models'));
    const responseData = OpenRouterModelsResponseSchema.parse(await response.json());

    expect(response.status).toBe(200);
    expect(responseData.data.find(item => item.id === 'acme/public-model-free')).toMatchObject({
      name: 'Custom acme/public-model-free',
      description: 'Public custom model',
      isFree: true,
      mayTrainOnYourPrompts: true,
    });
    expect(responseData.data.some(item => item.id === 'acme/private-model')).toBe(false);
    // Routing serves a definition without opencode settings over Chat Completions,
    // so the catalog must not guess a protocol from the id.
    const claudeReviewModel = responseData.data.find(item => item.id === 'acme/claude-review');
    expect(claudeReviewModel).toBeDefined();
    expect(claudeReviewModel).not.toHaveProperty('opencode');
    const sameIdModels = responseData.data.filter(item => item.id === 'some-other-model');
    expect(sameIdModels).toHaveLength(1);
    expect(sameIdModels[0].name).toBe('Custom some-other-model');
    expect(responseData.data.some(item => item.id.toLowerCase() === 'acme/unavailable-model')).toBe(
      false
    );
  });

  test.each([
    ['hides', 'CU', false],
    ['lists', 'US', true],
    ['lists', null, true],
  ])(
    '%s a country-restricted public custom LLM for country %s, still claiming its id',
    async (_verb, countryCode, listed) => {
      mockAuth = { user: null, organizationId: null };
      jest.mocked(getCustomLlmsById).mockResolvedValue(
        new Map([
          [
            'some-other-model',
            {
              public_id: 'some-other-model',
              encrypted_api_key: null,
              definition: {
                display_name: 'Custom some-other-model',
                context_length: 1000,
                max_completion_tokens: 100,
                base_url: 'https://upstream.example.com/v1',
                public: { inference_providers: ['acme'], description: 'Public custom model' },
                country_deny_list: ['CU'],
              },
            },
          ],
        ])
      );
      global.fetch = jest
        .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValue(createMockResponse({ jsonData: liveCatalogue }));

      const response = await GET(
        createTestRequest(
          '/api/v1/models',
          countryCode ? { 'x-vercel-ip-country': countryCode } : undefined
        )
      );
      const responseData = OpenRouterModelsResponseSchema.parse(await response.json());

      expect(response.status).toBe(200);
      expect(responseData.data.filter(item => item.id === 'some-other-model')).toEqual(
        listed ? [expect.objectContaining({ name: 'Custom some-other-model' })] : []
      );
    }
  );

  test('omits the Enkrypt field when no score is available', async () => {
    global.fetch = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(createMockResponse({ jsonData: liveCatalogue }));

    const response = await GET(createTestRequest('/api/v1/models'));
    const responseData = OpenRouterModelsResponseSchema.parse(await response.json());

    expect(response.status).toBe(200);
    expect(responseData.data.length).toBeGreaterThan(0);
    for (const model of responseData.data) {
      expect(model).not.toHaveProperty('enkrypt');
    }
  });
});

describe('gateway catalog response', () => {
  test('retains Enkrypt and Terminal Bench in the gateway catalog response', async () => {
    jest.mocked(mockRows).mockResolvedValueOnce(new Map([['some-other-model', enkryptBenchmark]]));
    global.fetch = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(createMockResponse({ jsonData: liveCatalogue }));

    const response = await GET(createTestRequest('/api/v1/models'));

    expect(captureException).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    const responseData = OpenRouterModelsResponseSchema.parse(await response.json());
    const model = responseData.data.find(item => item.id === 'some-other-model');
    expect(model?.enkrypt).toEqual(publishedEnkryptBenchmark);
    expect(model?.terminalBench).toEqual({ overallScore: 0.551, avgAttemptCostUsd: 53.37 });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('Enkrypt catalog publication boundaries', () => {
  test.each([['/api/v1/models', GET]])(
    'withholds cached and raw upstream scores at %s when publication is disabled',
    async (path, handler) => {
      mockPublicationEnabled = false;
      jest.mocked(mockRows).mockResolvedValue(new Map([['some-other-model', enkryptBenchmark]]));
      const upstreamModels = mockOpenRouterModels.data.map(model => ({
        ...model,
        enkrypt: publishedEnkryptBenchmark,
      }));
      const upstream = cataloguePayload(upstreamModels);
      global.fetch = jest
        .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValue(createMockResponse({ jsonData: upstream }));

      const response = await handler(createTestRequest(path));
      const data = OpenRouterModelsResponseSchema.parse(await response.json());
      expect(response.status).toBe(200);
      expect(data.data.length).toBeGreaterThan(0);
      for (const model of data.data) expect(model).not.toHaveProperty('enkrypt');
      expect(data.data.find(model => model.id === 'some-other-model')?.terminalBench).toEqual({
        overallScore: 0.551,
        avgAttemptCostUsd: 53.37,
      });
      expect(upstreamModels[0]?.enkrypt).toEqual(publishedEnkryptBenchmark);
    }
  );

  test.each([true, false])(
    'never trusts raw upstream scores with publication %s',
    async enabled => {
      mockPublicationEnabled = enabled;
      const upstreamModels = mockOpenRouterModels.data.map(model => ({
        ...model,
        enkrypt: { untrusted: true },
      }));
      const upstream = cataloguePayload(upstreamModels);
      global.fetch = jest
        .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValue(createMockResponse({ jsonData: upstream }));

      const raw = await getRawOpenRouterModels();
      const catalog = await GET(createTestRequest('/api/v1/models'));
      const transcription = await transcriptionModelsGET(
        createTestRequest('/api/v1/transcription-models')
      );
      expect(catalog.status).toBe(200);
      expect(transcription.status).toBe(200);
      for (const response of [raw, await catalog.json(), await transcription.json()]) {
        const data = OpenRouterModelsResponseSchema.parse(response);
        for (const model of data.data) expect(model).not.toHaveProperty('enkrypt');
      }
      expect(upstreamModels[0]?.enkrypt).toEqual({ untrusted: true });
    }
  );

  test('recomputes freshness and the kill switch on each response from the same cached snapshot', async () => {
    const cached = new Map([['some-other-model', enkryptBenchmark]]);
    jest.mocked(mockRows).mockResolvedValue(cached);
    global.fetch = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(createMockResponse({ jsonData: liveCatalogue }));
    const staleAfter = Date.parse(publishedEnkryptBenchmark.staleAfter);
    jest.mocked(Date.now).mockReturnValue(staleAfter - 1);
    const freshResponse = await GET(createTestRequest('/api/v1/models'));
    const fresh = OpenRouterModelsResponseSchema.parse(await freshResponse.json());
    expect(fresh.data.find(model => model.id === 'some-other-model')?.enkrypt).toEqual(
      publishedEnkryptBenchmark
    );

    jest.mocked(Date.now).mockReturnValue(staleAfter);
    const staleResponse = await GET(createTestRequest('/api/v1/models'));
    const stale = OpenRouterModelsResponseSchema.parse(await staleResponse.json());
    expect(stale.data.find(model => model.id === 'some-other-model')?.enkrypt).toEqual({
      ...publishedEnkryptBenchmark,
      freshness: 'stale',
    });

    mockPublicationEnabled = false;
    const disabledResponse = await GET(createTestRequest('/api/v1/models'));
    const disabled = OpenRouterModelsResponseSchema.parse(await disabledResponse.json());
    for (const model of disabled.data) expect(model).not.toHaveProperty('enkrypt');
    expect(cached.get('some-other-model')).toEqual(enkryptBenchmark);
  });

  test.each([['/api/v1/models', GET]])(
    'retains verified lastCheckedAt in the %s schema without leaking server metadata',
    async (path, handler) => {
      const checkedAt = '2026-08-30T00:00:00.000Z';
      const verification = { checkedAt, scoreHash: fingerprintEnkryptScore(enkryptBenchmark) };
      const snapshot = Object.freeze({ ...enkryptBenchmark, verification });
      jest.mocked(mockRows).mockResolvedValue(new Map([['some-other-model', snapshot]]));
      global.fetch = jest
        .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValue(createMockResponse({ jsonData: liveCatalogue }));
      const checked = {
        ...publishedEnkryptBenchmark,
        lastCheckedAt: checkedAt,
        staleAfter: '2026-08-31T02:00:00.000Z',
      };
      jest.mocked(Date.now).mockReturnValue(Date.parse(checked.staleAfter) - 1);
      const response = await handler(createTestRequest(path));
      expect(response.status).toBe(200);
      const raw = await response.json();
      expect(JSON.stringify(raw)).not.toContain(verification.scoreHash);
      const model = OpenRouterModelsResponseSchema.parse(raw).data.find(
        item => item.id === 'some-other-model'
      );
      expect(model?.enkrypt).toEqual(checked);
      expect(model?.enkrypt).not.toHaveProperty('verification');
      expect(model?.terminalBench).toEqual({ overallScore: 0.551, avgAttemptCostUsd: 53.37 });
      expect(mockRows).toHaveBeenCalledTimes(1);
      expect(mockReplicaLoads).toHaveBeenCalledTimes(1);
      expect(mockPrimaryLoads).not.toHaveBeenCalled();

      jest.mocked(Date.now).mockReturnValue(Date.parse(checked.staleAfter));
      const stale = OpenRouterModelsResponseSchema.parse(
        await (await handler(createTestRequest(path))).json()
      );
      expect(stale.data.find(item => item.id === 'some-other-model')?.enkrypt).toEqual({
        ...checked,
        freshness: 'stale',
      });
      mockPublicationEnabled = false;
      const disabled = OpenRouterModelsResponseSchema.parse(
        await (await handler(createTestRequest(path))).json()
      );
      expect(disabled.data.find(item => item.id === 'some-other-model')).not.toHaveProperty(
        'enkrypt'
      );
      expect(snapshot).toEqual({ ...enkryptBenchmark, verification });
    }
  );

  test('withholds future snapshots and preserves missing upstream source', async () => {
    const withoutSource = { ...enkryptBenchmark };
    delete withoutSource.source;
    jest.mocked(mockRows).mockResolvedValue(new Map([['some-other-model', withoutSource]]));
    global.fetch = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(createMockResponse({ jsonData: liveCatalogue }));
    const response = await GET(createTestRequest('/api/v1/models'));
    const data = OpenRouterModelsResponseSchema.parse(await response.json());
    const published = data.data.find(model => model.id === 'some-other-model')?.enkrypt;
    expect(published).toBeDefined();
    expect(published).not.toHaveProperty('source');

    jest.mocked(Date.now).mockReturnValue(Date.parse(enkryptBenchmark.ingestedAt) - 1);
    const futureResponse = await GET(createTestRequest('/api/v1/models'));
    const future = OpenRouterModelsResponseSchema.parse(await futureResponse.json());
    for (const model of future.data) expect(model).not.toHaveProperty('enkrypt');
  });
});

describe('shared stats and catalog snapshot', () => {
  function listStats() {
    return statsGET(createTestRequest('/api/models/stats'));
  }

  function detailStats(slug = 'some-other-model') {
    return statGET(createTestRequest('/api/models/stats/model'), {
      params: Promise.resolve({ slug }),
    });
  }

  function catalog() {
    return GET(createTestRequest('/api/v1/models'));
  }

  beforeEach(() => {
    mockRows.mockResolvedValue(new Map([['some-other-model', enkryptBenchmark]]));
    global.fetch = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(createMockResponse({ jsonData: liveCatalogue }));
  });

  test('loads one snapshot per read client for concurrent and sequential list, detail, and catalog responses', async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => Promise.all([listStats(), detailStats(), catalog()]))
    );
    for (const [all, one, catalogResponse] of responses) {
      expect((await all.json())[0].benchmarks.enkrypt).toEqual(publishedEnkryptBenchmark);
      expect((await one.json()).benchmarks.enkrypt).toEqual(publishedEnkryptBenchmark);
      const data = OpenRouterModelsResponseSchema.parse(await catalogResponse.json());
      expect(data.data.find(model => model.id === 'some-other-model')?.enkrypt).toEqual(
        publishedEnkryptBenchmark
      );
    }
    for (let i = 0; i < 20; i++) await Promise.all([listStats(), detailStats(), catalog()]);
    const missing = await Promise.all(
      Array.from({ length: 100 }, (_, i) => detailStats(`missing-${i}`))
    );
    expect(missing.every(response => response.status === 404)).toBe(true);
    expect(mockPrimaryLoads).toHaveBeenCalledTimes(1);
    expect(mockReplicaLoads).toHaveBeenCalledTimes(1);
    expect(mockRows).toHaveBeenCalledTimes(2);
  });

  test('withholds expired eligibility in both stats and catalogs on repeated refresh failures', async () => {
    await listStats();
    await catalog();
    jest.mocked(Date.now).mockReturnValue(Date.parse(enkryptBenchmark.ingestedAt) + 300_000);
    mockRows.mockRejectedValue(new Error('unavailable'));
    for (let i = 0; i < 10; i++) {
      const [all, one, catalogResponse] = await Promise.all([
        listStats(),
        detailStats(),
        catalog(),
      ]);
      expect((await all.json())[0].benchmarks).not.toHaveProperty('enkrypt');
      expect((await one.json()).benchmarks).not.toHaveProperty('enkrypt');
      const data = OpenRouterModelsResponseSchema.parse(await catalogResponse.json());
      expect(data.data.find(model => model.id === 'some-other-model')).not.toHaveProperty(
        'enkrypt'
      );
    }
    expect(mockPrimaryLoads).toHaveBeenCalledTimes(2);
    expect(mockReplicaLoads).toHaveBeenCalledTimes(2);
    expect(mockRows).toHaveBeenCalledTimes(4);
  });

  test.each(['deadline', 'invalidation', 'disabled'] as const)(
    'rechecks %s after an asynchronous sibling benchmark load',
    async boundary => {
      await listStats();
      const entered = Promise.withResolvers<void>();
      const pending =
        Promise.withResolvers<Map<string, { overallScore: number; avgAttemptCostUsd: number }>>();
      jest.mocked(getTerminalBenchSummaries).mockImplementationOnce(() => {
        entered.resolve();
        return pending.promise;
      });
      const response = catalog();
      await entered.promise;
      if (boundary === 'deadline') {
        jest.mocked(Date.now).mockReturnValue(Date.now() + 300_000);
      } else if (boundary === 'invalidation') {
        invalidateModelStatsCache();
      } else {
        mockPublicationEnabled = false;
      }
      mockRows.mockRejectedValue(new Error('unavailable'));
      pending.resolve(new Map());
      const data = OpenRouterModelsResponseSchema.parse(await (await response).json());
      expect(data.data.find(model => model.id === 'some-other-model')).not.toHaveProperty(
        'enkrypt'
      );
      expect(mockRows).toHaveBeenCalledTimes(boundary === 'disabled' ? 1 : 2);
    }
  );
});

describe('final Enkrypt serialization boundaries', () => {
  const stages = [
    ['direct', 'opencode'],
    ['anonymous', 'autoRouting'],
    ['authenticated', 'autoRouting'],
    ['authenticated', 'byokModels'],
    ['authenticated', 'byokProviders'],
    ['authenticated', 'byokAvailability'],
    ['organization', 'organization'],
    ['organization', 'autoRouting'],
  ] as const;
  type Stage = (typeof stages)[number][1];
  type Branch = (typeof stages)[number][0];

  function pauseAt(stage: Stage) {
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    async function pause() {
      entered.resolve();
      await released.promise;
    }
    switch (stage) {
      case 'opencode':
        jest.mocked(getGatewayOpenCodeSettings).mockImplementationOnce(async (...args) => {
          await pause();
          return realModelSettings.getGatewayOpenCodeSettings(...args);
        });
        break;
      case 'autoRouting':
        jest.mocked(addAutoRoutingModels).mockImplementationOnce(async (...args) => {
          await pause();
          return realAutoRouting.addAutoRoutingModels(...args);
        });
        break;
      case 'byokModels':
        jest.mocked(getDirectByokModelsForUser).mockImplementationOnce(async (...args) => {
          await pause();
          return realDirectByok.getDirectByokModelsForUser(...args);
        });
        break;
      case 'byokProviders':
        jest.mocked(getUserByokProviderIds).mockImplementationOnce(async () => {
          await pause();
          return [];
        });
        break;
      case 'byokAvailability':
        jest.mocked(addUserByokAvailability).mockImplementationOnce(async (...args) => {
          await pause();
          return realByok.addUserByokAvailability(...args);
        });
        break;
      case 'organization':
        jest.mocked(getAvailableModelsForOrganization).mockImplementationOnce(async () => {
          const data = await organizationModels();
          await pause();
          return data;
        });
    }
    return { entered: entered.promise, release: released.resolve };
  }

  async function organizationModels(): Promise<OpenRouterModelsResponse> {
    const response = await getEnhancedOpenRouterModels({ countryCode: null });
    return { ...response, data: response.data.filter(model => model.id === 'some-other-model') };
  }

  function configureBranch(branch: Branch) {
    if (branch === 'anonymous') mockAuth = { user: null, organizationId: null };
    if (branch === 'organization') {
      mockAuth = { user: { id: 'test-user-id' }, organizationId: 'test-org-id' };
      jest.mocked(getAvailableModelsForOrganization).mockImplementation(organizationModels);
    }
  }

  async function responseFor(branch: Branch) {
    if (branch === 'direct') return getEnhancedOpenRouterModels({ countryCode: null });
    const response = await GET(createTestRequest('/api/v1/models'));
    expect(response.status).toBe(200);
    return OpenRouterModelsResponseSchema.parse(await response.json());
  }

  function primeSnapshot(branch: Branch) {
    return branch === 'direct' ? getEnkryptBenchmarks() : getEnkryptBenchmarks({ fromDb: readDb });
  }

  beforeEach(() => {
    mockRows.mockResolvedValue(new Map([['some-other-model', enkryptBenchmark]]));
    global.fetch = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(createMockResponse({ jsonData: liveCatalogue }));
  });

  describe.each(['deadline', 'invalidation'] as const)('%s while awaiting enrichment', boundary => {
    describe.each(['failure', 'hidden', 'verified'] as const)('refresh returns %s', refresh => {
      test.each(stages)('%s response rechecks after %s', async (branch, stage) => {
        configureBranch(branch);
        await primeSnapshot(branch);
        const pending = pauseAt(stage);
        const response = responseFor(branch);
        await pending.entered;
        expect(mockRows).toHaveBeenCalledTimes(branch === 'organization' ? 2 : 1);
        if (boundary === 'deadline') jest.mocked(Date.now).mockReturnValue(Date.now() + 300_000);
        else invalidateModelStatsCache();
        const updated = { ...enkryptBenchmark, risk_score: 9 };
        const verification = {
          checkedAt: new Date(Date.now()).toISOString(),
          scoreHash: fingerprintEnkryptScore(updated),
        };
        if (refresh === 'failure') mockRows.mockRejectedValue(new Error('unavailable'));
        else
          mockRows.mockResolvedValue(
            new Map([
              [
                'some-other-model',
                {
                  ...updated,
                  verification,
                  isStealth: refresh === 'hidden',
                },
              ],
            ])
          );
        pending.release();
        const result = await response;
        const model = result.data.find(model => model.id === 'some-other-model');
        expect(model).toBeDefined();
        if (refresh === 'verified') {
          expect(model?.enkrypt).toMatchObject({
            risk_score: 9,
            lastCheckedAt: verification.checkedAt,
            freshness: 'fresh',
          });
        } else expect(model).not.toHaveProperty('enkrypt');
        expect(model?.terminalBench).toEqual({ overallScore: 0.551, avgAttemptCostUsd: 53.37 });
        expect(mockRows).toHaveBeenCalledTimes(branch === 'organization' ? 3 : 2);
        for (const field of ['verification', 'scoreHash', 'observedAt', 'generation', 'entries']) {
          expect(JSON.stringify(result)).not.toContain(field);
        }
        if (branch === 'organization') {
          const [organizationId, subject, audience, options] =
            jest.mocked(getAvailableModelsForOrganization).mock.lastCall ?? [];
          expect(organizationId).toBe('test-org-id');
          expect(subject).toEqual({ type: 'member', kiloUserId: 'test-user-id' });
          expect(audience).toBe('member');
          expect(options?.fromDb).toBe(readDb);
          expect(result.data.map(model => model.id)).toEqual(['some-other-model']);
          expect(getDirectByokModelsForUser).not.toHaveBeenCalled();
        }
      });
    });
  });

  test.each(stages)(
    '%s response applies a kill switch during %s without another query',
    async (branch, stage) => {
      configureBranch(branch);
      await primeSnapshot(branch);
      const pending = pauseAt(stage);
      const response = responseFor(branch);
      await pending.entered;
      mockPublicationEnabled = false;
      pending.release();
      const result = await response;
      for (const model of result.data) expect(model).not.toHaveProperty('enkrypt');
      expect(mockRows).toHaveBeenCalledTimes(branch === 'organization' ? 2 : 1);
    }
  );

  test.each(['authenticated', 'organization'] as const)(
    'sanitizes appended %s models without changing availability',
    async branch => {
      configureBranch(branch);
      const original = mockOpenRouterModels.data.find(model => model.id === 'some-other-model');
      if (!original) throw new Error('Expected catalog fixture');
      const byok = {
        ...original,
        id: 'byok/provider/model',
        canonical_slug: 'byok/provider/model',
        hugging_face_id: '',
        architecture: { ...original.architecture, modality: 'text->text', instruct_type: null },
        top_provider: {
          ...original.top_provider,
          context_length: 1000,
          max_completion_tokens: 100,
        },
        per_request_limits: null,
        supported_parameters: ['temperature'],
        default_parameters: {},
        preferredIndex: undefined,
        hasUserByokAvailable: true,
        isFree: false,
        opencode: { ai_sdk_provider: undefined, variants: undefined },
        enkrypt: publishedEnkryptBenchmark,
      };
      jest.mocked(getDirectByokModelsForUser).mockResolvedValue([byok]);
      const appended = [byok];
      if (branch === 'organization') {
        jest
          .mocked(getAvailableModelsForOrganization)
          .mockResolvedValue({ data: [original, ...appended] });
      }
      const result = await responseFor(branch);
      for (const { enkrypt: _enkrypt, ...expected } of appended) {
        expect(result.data.find(model => model.id === expected.id)).toEqual(
          OpenRouterModelsResponseSchema.parse({ data: [expected] }).data[0]
        );
      }
      expect(byok.enkrypt).toEqual(publishedEnkryptBenchmark);
      expect(mockRows).toHaveBeenCalledTimes(1);
    }
  );
});

describe('getOpenRouterTranscriptionModels', () => {
  function expectNoCatalogueReportContains(marker: string) {
    const reports = [warnExceptInTest, errorExceptInTest, captureException, captureMessage];
    for (const report of reports) {
      expect(inspect(jest.mocked(report).mock.calls, { depth: null }).includes(marker)).toBe(false);
    }
  }

  function mockTranscriptionFetch() {
    const fetchMock = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValue(createMockResponse({ jsonData: liveCatalogue }));
    global.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  }

  test('hits the local fake LLM models URL in local fake mode', async () => {
    const nextEnv = {
      ...process.env,
      NODE_ENV: 'development',
      FAKE_LLM_URL: 'http://localhost:8811',
    };
    const env = jest.replaceProperty(process, 'env', nextEnv as NodeJS.ProcessEnv);
    const fetchMock = mockTranscriptionFetch();

    const result = await getOpenRouterTranscriptionModels();

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://localhost:8811/api/openrouter/models?output_modalities=transcription'
    );
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer local-fake-llm');
    expect(result.data).toBeDefined();
    env.restore();
  });

  test('hits OpenRouter outside local fake mode', async () => {
    const fetchMock = mockTranscriptionFetch();

    const result = await getOpenRouterTranscriptionModels();

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://openrouter.ai/api/v1/models?output_modalities=transcription'
    );
    expect(result.data).toBeDefined();
  });

  test.each([
    ['malformed credentials', '\n', 0, 'Invalid provider credential header'],
    ['a transport rejection', '', 1, 'OpenRouter transcription models request failed'],
  ])(
    'does not report credentials on a catalogue miss with %s',
    async (_, suffix, fetches, reason) => {
      const marker = 'synthetic-openrouter-catalogue-key';
      const key = `${marker}${suffix}`;
      const originalRead = globalThis.__kilocodeServerSecretRead;
      installServerSecretRead(async (name, fallback) =>
        name === 'OPENROUTER_API_KEY' ? key : fallback
      );
      const fetchMock = jest.spyOn(global, 'fetch').mockRejectedValue(new TypeError(key));

      try {
        const response = await transcriptionModelsGET(
          createTestRequest('/api/v1/transcription-models')
        );

        expect(fetchMock.mock.calls.length).toBe(fetches);
        expect(readDb.select).toHaveBeenCalledWith({ data: ai_gateway_metadata_cache.data });
        expect(response.status).toBe(500);
        expect(warnExceptInTest).toHaveBeenCalledWith(expect.stringContaining(reason));
        expect(captureException).toHaveBeenCalledWith(
          new Error(reason),
          expect.objectContaining({ tags: { endpoint: 'gateway/transcription-models' } })
        );
        expectNoCatalogueReportContains(marker);
      } finally {
        globalThis.__kilocodeServerSecretRead = originalRead;
      }
    }
  );

  const responseMarker = 'testEcho';
  test.each([
    {
      scenario: 'a response stream failure',
      makeResponse: () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error(responseMarker));
            },
          })
        ),
      reason: 'response body could not be read as JSON',
    },
    {
      scenario: 'invalid JSON',
      makeResponse: () => new Response(responseMarker),
      reason: 'response body could not be read as JSON',
    },
    {
      scenario: 'an unsuccessful HTTP status',
      makeResponse: () => new Response(null, { status: 503, statusText: responseMarker }),
      reason: 'request returned an unsuccessful status',
    },
  ])('reports only safe diagnostics for $scenario', async ({ makeResponse, reason }) => {
    const upstream = makeResponse();
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(upstream);

    const response = await transcriptionModelsGET(
      createTestRequest('/api/v1/transcription-models')
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readDb.select).toHaveBeenCalledWith({ data: ai_gateway_metadata_cache.data });
    expect(response.status).toBe(500);
    expectNoCatalogueReportContains(responseMarker);
    const message = `OpenRouter transcription models ${reason} (HTTP ${upstream.status})`;
    expect(warnExceptInTest).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(captureException).toHaveBeenCalledWith(new Error(message), {
      tags: { endpoint: 'openrouter/transcription-models', source: 'openrouter_api' },
      extra: { status: upstream.status },
    });
  });
});

afterEach(() => {
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});
