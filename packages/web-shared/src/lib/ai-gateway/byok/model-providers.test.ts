// @jest-needs-db
import { beforeEach, describe, expect, test } from '@jest/globals';
import {
  addUserByokAvailability,
  getModelUserByokProviders,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { canRouteToVercel } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import {
  createUserByokAvailabilityContext,
  hasEnabledUserByokForModel,
} from '@kilocode/web-shared/lib/ai-gateway/byok/availability';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import {
  getVercelLanguageModelIdsFromDatabase,
  getVercelModelsMetadataFromDatabase,
  isValidOpenRouterModelId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type { GatewayModelWithEndpoints } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  getVercelModelsMetadataFromDatabase: jest.fn(),
  getVercelLanguageModelIdsFromDatabase: jest.fn(),
  getVercelLanguageModelIds: jest.fn((models: Record<string, { id: string; type?: string }>) =>
    Object.values(models)
      .filter(model => model.type === 'language')
      .map(model => model.id)
  ),
  extractVercelInferenceProviderIdsFromModel: jest.fn(
    (model: { endpoints: Array<{ provider_name?: string }> }) => [
      ...new Set(
        model.endpoints
          .map(endpoint => endpoint.provider_name)
          .filter((providerName): providerName is string => providerName !== undefined)
      ),
    ]
  ),
  isValidOpenRouterModelId: jest.fn(),
  resolveOpenRouterModelAlias: jest.fn(async (modelId: string) => modelId),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel', () => ({
  mapModelIdToVercel: jest.fn(async (modelId: string) => modelId),
  getVercelModelIdOverrides: jest.fn(async () => new Map()),
  mapResolvedModelIdToVercel: jest.fn((modelId: string) => modelId),
  mapVercelModelIdToOpenRouter: jest.fn((modelId: string) => modelId),
  resolveVercelModelId: jest.fn(async (modelId: string) => ({
    vercelModelId: modelId,
    overrides: new Map(),
  })),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/ai-gateway/providers/vercel'
  );
  return { __esModule: true, ...actual, canRouteToVercel: jest.fn() };
});

const ROUTES: ReadonlySet<string> = new Set(['groq']);
const SONNET = 'anthropic/claude-sonnet-4.5';
const OPENROUTER_ONLY_MODEL = 'vendor/openrouter-only';

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(canRouteToVercel).mockReset();
  jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue({
    [SONNET]: {
      id: SONNET,
      name: SONNET,
      type: 'language',
      endpoints: [{ provider_name: 'anthropic' }, { provider_name: 'bedrock' }],
    } as GatewayModelWithEndpoints,
  });
  jest.mocked(getVercelLanguageModelIdsFromDatabase).mockResolvedValue(new Set([SONNET]));
  jest.mocked(isValidOpenRouterModelId).mockResolvedValue(true);
});

describe('addUserByokAvailability', () => {
  const sonnet = { id: SONNET } as OpenRouterCatalogModel;

  test('marks a Vercel AI Gateway key available only when Vercel honors the allowed providers', async () => {
    const [restricted] = await addUserByokAvailability(
      [sonnet],
      ['vercel-ai-gateway'],
      () => ROUTES
    );
    const [unrestricted] = await addUserByokAvailability([sonnet], ['vercel-ai-gateway']);

    expect(restricted.hasUserByokAvailable).toBe(false);
    expect(unrestricted.hasUserByokAvailable).toBe(true);
    expect(getVercelModelsMetadataFromDatabase).toHaveBeenCalledTimes(2);
    expect(getVercelLanguageModelIdsFromDatabase).not.toHaveBeenCalled();
    expect(canRouteToVercel).not.toHaveBeenCalled();
  });

  test('maps vertexAnthropic endpoints to vertex for restricted allow-lists', async () => {
    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue({
      [SONNET]: {
        id: SONNET,
        name: SONNET,
        type: 'language',
        endpoints: [{ provider_name: 'vertexAnthropic' }],
      } as GatewayModelWithEndpoints,
    });

    const [allowed] = await addUserByokAvailability(
      [sonnet],
      ['vercel-ai-gateway'],
      () => new Set(['google-vertex'])
    );
    const [blocked] = await addUserByokAvailability(
      [sonnet],
      ['vercel-ai-gateway'],
      () => new Set(['groq'])
    );

    expect(allowed.hasUserByokAvailable).toBe(true);
    expect(blocked.hasUserByokAvailable).toBe(false);
  });

  test('marks an OpenRouter key available regardless of allowed providers', async () => {
    const [model] = await addUserByokAvailability([sonnet], ['openrouter'], () => ROUTES);

    expect(model.hasUserByokAvailable).toBe(true);
  });

  test('skips catalog discovery when no key is enabled', async () => {
    const [model] = await addUserByokAvailability([sonnet], []);

    expect(model.hasUserByokAvailable).toBe(false);
    expect(getVercelModelsMetadataFromDatabase).not.toHaveBeenCalled();
    expect(getVercelLanguageModelIdsFromDatabase).not.toHaveBeenCalled();
    expect(isValidOpenRouterModelId).not.toHaveBeenCalled();
  });

  test('skips gateway discovery when only inference provider keys are enabled', async () => {
    const [model] = await addUserByokAvailability([sonnet], ['anthropic']);

    expect(model.hasUserByokAvailable).toBe(true);
    expect(getVercelLanguageModelIdsFromDatabase).not.toHaveBeenCalled();
    expect(isValidOpenRouterModelId).not.toHaveBeenCalled();
  });

  test('skips inference metadata when only gateway keys are enabled', async () => {
    const [model] = await addUserByokAvailability([sonnet], ['openrouter']);

    expect(model.hasUserByokAvailable).toBe(true);
    expect(getVercelModelsMetadataFromDatabase).not.toHaveBeenCalled();
  });
});

describe('hasEnabledUserByokForModel', () => {
  const empty = new Set<string>();
  const virtualOnly = new Set(['virtual']);

  test.each([{ providerId: 'vercel-ai-gateway' as const }, { providerId: 'openrouter' as const }])(
    'denies empty and virtual-only allow-lists for $providerId with and without a context',
    async ({ providerId }) => {
      const context = await createUserByokAvailabilityContext();

      for (const allowedProviders of [empty, virtualOnly]) {
        expect(
          await hasEnabledUserByokForModel({
            modelId: SONNET,
            modelProviders: [providerId],
            enabledProviderIds: new Set([providerId]),
            allowedProviders,
          })
        ).toBe(false);
        expect(
          await hasEnabledUserByokForModel({
            modelId: SONNET,
            modelProviders: [providerId],
            enabledProviderIds: new Set([providerId]),
            allowedProviders,
            context,
          })
        ).toBe(false);
      }
      expect(canRouteToVercel).not.toHaveBeenCalled();
    }
  );

  test('keeps gateway keys eligible for unrestricted and non-virtual allow-lists', async () => {
    expect(
      await hasEnabledUserByokForModel({
        modelId: SONNET,
        modelProviders: ['openrouter'],
        enabledProviderIds: new Set(['openrouter']),
        allowedProviders: undefined,
      })
    ).toBe(true);
    expect(
      await hasEnabledUserByokForModel({
        modelId: SONNET,
        modelProviders: ['openrouter'],
        enabledProviderIds: new Set(['openrouter']),
        allowedProviders: new Set(['groq']),
      })
    ).toBe(true);

    jest.mocked(canRouteToVercel).mockResolvedValue(true);
    expect(
      await hasEnabledUserByokForModel({
        modelId: SONNET,
        modelProviders: ['vercel-ai-gateway'],
        enabledProviderIds: new Set(['vercel-ai-gateway']),
        allowedProviders: new Set(['groq', 'virtual']),
      })
    ).toBe(true);
    expect(canRouteToVercel).toHaveBeenCalledWith(SONNET, { only: ['groq'] });

    const context = await createUserByokAvailabilityContext();
    expect(
      await hasEnabledUserByokForModel({
        modelId: SONNET,
        modelProviders: ['vercel-ai-gateway'],
        enabledProviderIds: new Set(['vercel-ai-gateway']),
        allowedProviders: new Set(['groq', 'virtual']),
        context,
      })
    ).toBe(false);
    expect(
      await hasEnabledUserByokForModel({
        modelId: SONNET,
        modelProviders: ['vercel-ai-gateway'],
        enabledProviderIds: new Set(['vercel-ai-gateway']),
        allowedProviders: new Set(['anthropic', 'virtual']),
        context,
      })
    ).toBe(true);
  });
});

describe('getModelUserByokProviders', () => {
  test('lists inference provider keys before gateway keys in preference order', async () => {
    expect(await getModelUserByokProviders(SONNET)).toEqual([
      'anthropic',
      'bedrock',
      'vercel-ai-gateway',
      'openrouter',
    ]);
  });

  test('offers only the OpenRouter key for models Vercel does not serve', async () => {
    expect(await getModelUserByokProviders(OPENROUTER_ONLY_MODEL)).toEqual(['openrouter']);
  });

  test('offers no OpenRouter key for models OpenRouter does not list', async () => {
    jest.mocked(isValidOpenRouterModelId).mockResolvedValue(false);

    expect(await getModelUserByokProviders(OPENROUTER_ONLY_MODEL)).toEqual([]);
  });

  test('skips catalog lookups that cannot match an enabled key', async () => {
    expect(await getModelUserByokProviders(SONNET, new Set(['anthropic']))).toEqual([
      'anthropic',
      'bedrock',
    ]);
    expect(getVercelLanguageModelIdsFromDatabase).not.toHaveBeenCalled();
    expect(isValidOpenRouterModelId).not.toHaveBeenCalled();

    jest.clearAllMocks();
    expect(await getModelUserByokProviders(SONNET, new Set(['openrouter']))).toEqual([
      'vercel-ai-gateway',
      'openrouter',
    ]);
    expect(getVercelModelsMetadataFromDatabase).not.toHaveBeenCalled();
  });

  test('keeps free models on Kilo accounts', async () => {
    const modelId = 'vendor/model:free';
    jest.mocked(getVercelLanguageModelIdsFromDatabase).mockResolvedValue(new Set([modelId]));

    const providers = await getModelUserByokProviders(modelId);

    expect(providers).not.toContain('vercel-ai-gateway');
    expect(providers).not.toContain('openrouter');
  });
});
