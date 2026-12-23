import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from '@jest/globals';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';

type Metadata = Record<string, Record<string, unknown>>;
type CatalogModels = Array<{ catalogModelId: string; model: { id: string; name: string } }>;

const mockGetOpenRouterModelsMetadataFromDatabase = jest.fn<() => Promise<Metadata>>();
const mockGetVercelModelsMetadataFromDatabase = jest.fn<() => Promise<Metadata>>();
const mockGetSystemOneModelIds = jest.fn<() => Set<string>>();
const mockListCatalogModelsOfProvider =
  jest.fn<(provider: { id: string }) => Promise<CatalogModels>>();

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  );
  return {
    ...actual,
    getOpenRouterModelsMetadataFromDatabase: () => mockGetOpenRouterModelsMetadataFromDatabase(),
    getVercelModelsMetadataFromDatabase: () => mockGetVercelModelsMetadataFromDatabase(),
    getVercelLanguageModelIdsFromDatabase: jest.fn(async () => new Set<string>()),
    getSystemOneModelIds: () => mockGetSystemOneModelIds(),
    isValidOpenRouterModelId: jest.fn(async () => true),
  };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/ai-gateway-config-row', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/ai-gateway/providers/ai-gateway-config-row'
  ),
  readVercelModelIdOverridesConfig: jest.fn(async () => null),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models', () => ({
  getKiloEmbeddingModelCatalogFromDatabase: jest.fn(async () => null),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/ai-gateway/providers/openrouter'
  );
  return {
    ...actual,
    getOpenRouterTranscriptionModels: jest.fn(async () => ({ data: [] })),
  };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/model-list', () => ({
  cachedDirectByokModelList: () => async () => [],
  preloadDirectByokModelLists: async () => {},
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
  );
  return {
    ...actual,
    listCatalogModelsOfProvider: (provider: { id: string }) =>
      mockListCatalogModelsOfProvider(provider),
  };
});

const openRouterMetadata: Metadata = {
  'anthropic/claude-fixture': { id: 'anthropic/claude-fixture', name: 'Claude Fixture' },
};
const vercelMetadata: Metadata = {
  'anthropic/claude-fixture': {
    id: 'anthropic/claude-fixture',
    name: 'Claude Fixture',
    type: 'language',
    endpoints: [{ provider_name: 'anthropic' }],
  },
};

async function createTestCaller() {
  const { byokRouter } = await import('./byok-router');
  return createCallerFactory(byokRouter)({ user: { id: 'user-1' } } as never);
}

let caller: Awaited<ReturnType<typeof createTestCaller>>;
let invalidateSupportedModelsCache: () => void;

beforeAll(async () => {
  const routerModule = await import('./byok-router');
  invalidateSupportedModelsCache = routerModule.invalidateSupportedModelsCache;
  caller = await createTestCaller();
});

beforeEach(() => {
  jest.clearAllMocks();
  invalidateSupportedModelsCache();
  mockGetOpenRouterModelsMetadataFromDatabase.mockResolvedValue(openRouterMetadata);
  mockGetVercelModelsMetadataFromDatabase.mockResolvedValue(vercelMetadata);
  mockGetSystemOneModelIds.mockReturnValue(new Set());
  mockListCatalogModelsOfProvider.mockImplementation(async provider =>
    provider.id === 'zai-coding'
      ? [{ catalogModelId: 'z-ai/glm-5.2', model: { id: 'glm-5.2', name: 'GLM-5.2' } }]
      : []
  );
});

afterEach(() => {
  jest.useRealTimers();
});

afterAll(() => {
  invalidateSupportedModelsCache();
});

describe('byok derived model catalog cache', () => {
  test('serves repeated reads from one build and clears on invalidation', async () => {
    const first = await caller.listModelDetails({ catalogMode: false });
    const second = await caller.listModelDetails({ catalogMode: false });

    expect(second).toEqual(first);
    expect(first.anthropic).toContainEqual({
      id: 'anthropic/claude-fixture',
      name: 'Claude Fixture',
      costTracking: true,
    });
    expect(mockGetOpenRouterModelsMetadataFromDatabase).toHaveBeenCalledTimes(1);
    expect(mockGetVercelModelsMetadataFromDatabase).toHaveBeenCalledTimes(1);

    invalidateSupportedModelsCache();
    await caller.listModelDetails({ catalogMode: false });
    expect(mockGetOpenRouterModelsMetadataFromDatabase).toHaveBeenCalledTimes(2);
    expect(mockGetVercelModelsMetadataFromDatabase).toHaveBeenCalledTimes(2);
  });

  test('shares one in-flight build across concurrent reads', async () => {
    let resolveOpenRouter: (metadata: Metadata) => void = () => {};
    mockGetOpenRouterModelsMetadataFromDatabase.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveOpenRouter = resolve;
        })
    );

    const first = caller.listModelDetails({ catalogMode: false });
    const second = caller.listModelDetails({ catalogMode: false });
    await new Promise(resolve => setImmediate(resolve));

    expect(mockGetOpenRouterModelsMetadataFromDatabase).toHaveBeenCalledTimes(1);
    resolveOpenRouter(openRouterMetadata);
    const results = await Promise.all([first, second]);
    expect(results[1]).toEqual(results[0]);
  });

  test('does not cache a failed supported-model build', async () => {
    mockGetOpenRouterModelsMetadataFromDatabase.mockResolvedValueOnce({});

    await expect(caller.listModelDetails({ catalogMode: false })).rejects.toThrow(
      'No OpenRouter model metadata'
    );
    const result = await caller.listModelDetails({ catalogMode: false });

    expect(result.anthropic).toContainEqual({
      id: 'anthropic/claude-fixture',
      name: 'Claude Fixture',
      costTracking: true,
    });
    expect(mockGetOpenRouterModelsMetadataFromDatabase).toHaveBeenCalledTimes(2);
  });

  test('caches catalog-mode maps independently and expires them after 300 seconds', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const first = await caller.listModelDetails({ catalogMode: true });
    const second = await caller.listModelDetails({ catalogMode: true });
    const providerCalls = mockListCatalogModelsOfProvider.mock.calls.length;

    expect(second).toEqual(first);
    expect(first['zai-coding']).toEqual([
      { id: 'z-ai/glm-5.2', name: 'GLM-5.2', costTracking: false },
    ]);
    expect(mockListCatalogModelsOfProvider).toHaveBeenCalledTimes(providerCalls);
    expect(mockGetOpenRouterModelsMetadataFromDatabase).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(299_999);
    await caller.listModelDetails({ catalogMode: true });
    expect(mockListCatalogModelsOfProvider).toHaveBeenCalledTimes(providerCalls);

    jest.advanceTimersByTime(1);
    await caller.listModelDetails({ catalogMode: true });
    expect(mockListCatalogModelsOfProvider).toHaveBeenCalledTimes(providerCalls * 2);
    expect(mockGetOpenRouterModelsMetadataFromDatabase).toHaveBeenCalledTimes(2);
  });

  test('invalidates both derived maps', async () => {
    await caller.listModelDetails({ catalogMode: false });
    await caller.listModelDetails({ catalogMode: true });
    const catalogProviderCalls = mockListCatalogModelsOfProvider.mock.calls.length;

    invalidateSupportedModelsCache();
    await caller.listModelDetails({ catalogMode: false });
    await caller.listModelDetails({ catalogMode: true });

    expect(mockGetVercelModelsMetadataFromDatabase).toHaveBeenCalledTimes(2);
    expect(mockListCatalogModelsOfProvider).toHaveBeenCalledTimes(catalogProviderCalls * 2);
  });
});
