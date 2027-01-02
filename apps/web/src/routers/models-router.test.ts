/**
 * @jest-environment node
 */
import { beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { modelsRouter as ModelsRouter } from './models-router';
import type { createCallerFactory as CreateCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { ModelStats } from '@kilocode/db/schema';
import {
  KILO_AUTO_EFFICIENT_MODEL,
  KILO_AUTO_FREE_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import type { PublishedModelStat } from '@kilocode/web-shared/lib/model-stats/public-model-stats';
import { TRPCError } from '@trpc/server';

const mockGetEnhancedOpenRouterModels = jest.fn();
const mockGetPreferredModels = jest.fn();
const mockGetCustomPricingConfig = jest.fn();
const mockRequestCountryCode = jest.fn();
const mockGetPersonalModelList = jest.fn();
const mockLoadAvailableModelsForOrganization = jest.fn();
const mockResolveOrganizationAccess = jest.fn();
const mockAddAutoRoutingModels = jest.fn();
const mockGetModelsByProviderSnapshot = jest.fn();
const mockGetModelStatsSnapshot = jest.fn();

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getEnhancedOpenRouterModels: (...args: unknown[]) => mockGetEnhancedOpenRouterModels(...args),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/preferred-models', () => ({
  getPreferredModels: (...args: unknown[]) => mockGetPreferredModels(...args),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-pricing-config', () => ({
  getCustomPricingConfig: (...args: unknown[]) => mockGetCustomPricingConfig(...args),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/country-deny-list', () => ({
  requestCountryCode: (...args: unknown[]) => mockRequestCountryCode(...args),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/handlers/models', () => ({
  getPersonalModelList: (...args: unknown[]) => mockGetPersonalModelList(...args),
}));
jest.mock(
  '@kilocode/web-shared/routers/organizations/organization-available-models-procedure',
  () => ({
    loadAvailableModelsForOrganization: (...args: unknown[]) =>
      mockLoadAvailableModelsForOrganization(...args),
  })
);
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  assertSignedOrganizationScope: jest.fn(),
  resolveOrganizationAccess: (...args: unknown[]) => mockResolveOrganizationAccess(...args),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-models', () => ({
  addAutoRoutingModels: (...args: unknown[]) => mockAddAutoRoutingModels(...args),
}));
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server',
  () => ({
    getModelsByProviderSnapshot: (...args: unknown[]) => mockGetModelsByProviderSnapshot(...args),
  })
);
jest.mock('@kilocode/web-shared/lib/model-stats/model-stats-cache', () => ({
  MODEL_STATS_CACHE_TTL_MS: 5 * 60 * 1000,
  getModelStatsSnapshot: (...args: unknown[]) => mockGetModelStatsSnapshot(...args),
  isModelStatsSnapshotFresh: (snapshot: { observedAt: number; generation: number }) =>
    snapshot.generation === 0 &&
    Date.now() - snapshot.observedAt >= 0 &&
    Date.now() - snapshot.observedAt < 5 * 60 * 1000,
  onModelStatsCacheInvalidate: jest.fn(),
}));

let modelsRouter: typeof ModelsRouter;
let createCallerFactory: typeof CreateCallerFactory;

beforeAll(async () => {
  [{ modelsRouter }, { createCallerFactory }] = await Promise.all([
    import('./models-router'),
    import('@kilocode/web-shared/lib/trpc/init'),
  ]);
});

beforeEach(() => {
  jest.clearAllMocks();
  mockGetPreferredModels.mockResolvedValue([]);
  mockGetCustomPricingConfig.mockReturnValue({ free_models: [], expensive_models: [] });
  mockRequestCountryCode.mockReturnValue(null);
  mockAddAutoRoutingModels.mockImplementation(async (data: unknown[]) => data);
  mockResolveOrganizationAccess.mockResolvedValue({ kind: 'member', role: 'member' });
});

const ORGANIZATION_ID = 'a4f1c2d3-0000-4000-8000-9a1b2c3d4e01';
const PERSONAL_LIST = { data: [{ id: 'kilo/personal' }] };
const ORGANIZATION_LIST = { data: [{ id: 'kilo/organization' }] };

function caller() {
  return createCallerFactory(modelsRouter)({
    user: { id: 'models-router-test-user' } as TRPCContext['user'],
    headersList: new Headers(),
  });
}

describe('modelsRouter.list', () => {
  it('preserves the compact shape and adds variants, alias_target, and provider ids', async () => {
    mockGetEnhancedOpenRouterModels.mockResolvedValue({
      data: [
        {
          id: 'provider/model',
          name: 'Model',
          architecture: { input_modalities: ['text', 'image'] },
          opencode: { variants: { high: {}, low: {} } },
          alias_target: 'provider/target',
          inference_provider_ids: ['provider', 'other-provider'],
        },
        {
          id: 'provider/options-only',
          name: 'Options only',
          architecture: { input_modalities: ['text'] },
          opencode: {
            reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
          },
        },
        {
          id: 'provider/plain',
          name: 'Plain',
          architecture: { input_modalities: ['text'] },
          opencode: { variants: {} },
        },
        {
          id: 'provider/retiring',
          name: 'No settings',
          architecture: { input_modalities: ['text'] },
          retires_on: '2026-08-01',
        },
      ],
    });
    mockGetPreferredModels.mockResolvedValue(['provider/model']);

    const result = await caller().list();

    // Existing full-list contract stays identical when called with no input.
    expect(result).toEqual([
      {
        id: 'provider/model',
        name: 'Model',
        supportsVision: true,
        isPreferred: true,
        variants: ['high', 'low'],
        inference_provider_ids: ['provider', 'other-provider'],
        alias_target: 'provider/target',
      },
      {
        id: 'provider/options-only',
        name: 'Options only',
        supportsVision: false,
        isPreferred: false,
        variants: ['low', 'high'],
        inference_provider_ids: [],
      },
      {
        id: 'provider/plain',
        name: 'Plain',
        supportsVision: false,
        isPreferred: false,
        variants: [],
        inference_provider_ids: [],
      },
      {
        id: 'provider/retiring',
        name: 'No settings',
        supportsVision: false,
        isPreferred: false,
        variants: [],
        inference_provider_ids: [],
        retires_on: '2026-08-01',
      },
    ]);
  });

  it('returns an empty list when the catalog has no data', async () => {
    mockGetEnhancedOpenRouterModels.mockResolvedValue({});

    await expect(caller().list()).resolves.toEqual([]);
  });

  it('filters by query and preferredOnly and paginates with offset and limit', async () => {
    mockGetEnhancedOpenRouterModels.mockResolvedValue({
      data: [
        {
          id: 'anthropic/claude-opus',
          name: 'Anthropic: Claude Opus',
          architecture: { input_modalities: ['text', 'image'] },
        },
        {
          id: 'minimax/minimax-m3.1-flash',
          name: 'MiniMax: MiniMax M3.1 Flash',
          architecture: { input_modalities: ['text'] },
        },
        {
          id: 'minimax/minimax-m4',
          name: 'MiniMax: MiniMax M4',
          architecture: { input_modalities: ['text', 'image'] },
        },
      ],
    });
    mockGetPreferredModels.mockResolvedValue(['anthropic/claude-opus']);

    const preferred = await caller().list({ preferredOnly: true });
    expect(preferred.map(m => m.id)).toEqual(['anthropic/claude-opus']);

    const filtered = await caller().list({ query: '  MINIMAX  ' });
    expect(filtered.map(m => m.id)).toEqual(['minimax/minimax-m3.1-flash', 'minimax/minimax-m4']);

    const paged = await caller().list({ offset: 1, limit: 1 });
    expect(paged.map(m => m.id)).toEqual(['minimax/minimax-m3.1-flash']);

    const empty = await caller().list({ query: 'nonexistent-model' });
    expect(empty).toEqual([]);
  });
});

describe('modelsRouter.byProvider', () => {
  it('answers with no providers when no catalog snapshot is stored yet', async () => {
    mockGetModelsByProviderSnapshot.mockResolvedValue(null);

    await expect(caller().byProvider()).resolves.toEqual({ providers: [] });
  });

  it('projects the snapshot offerings with prices and data-policy guarantees', async () => {
    mockGetModelsByProviderSnapshot.mockResolvedValue({
      total_providers: 1,
      total_models: 1,
      generated_at: '2026-12-28T00:00:00.000Z',
      providers: [
        {
          name: 'Zeta',
          displayName: 'Zeta AI',
          slug: 'zeta-ai',
          headquarters: 'US',
          dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
          models: [
            {
              slug: 'zeta/big-model',
              name: 'Zeta: Big Model',
              author: 'zeta',
              description: 'A big model.',
              context_length: 200_000,
              input_modalities: ['text'],
              output_modalities: ['text'],
              group: 'zeta',
              updated_at: '2026-12-01T00:00:00.000Z',
              endpoint: {
                provider_display_name: 'Zeta AI',
                is_free: false,
                pricing: { prompt: '0.000001', completion: '0.000005' },
                data_policy: { safetyRetention: true },
                vercel_inference_regions: ['eu'],
              },
            },
          ],
        },
      ],
    });

    await expect(caller().byProvider()).resolves.toEqual({
      providers: [
        {
          slug: 'zeta-ai',
          displayName: 'Zeta AI',
          headquarters: 'US',
          byokOnly: false,
          noTraining: true,
          zdr: true,
          safetyRetention: true,
          models: [
            {
              modelId: 'zeta/big-model',
              variantId: 'zeta/big-model',
              modelName: 'Zeta: Big Model',
              description: 'A big model.',
              author: 'zeta',
              inputModalities: ['text'],
              outputModalities: ['text'],
              promptPrice: '$1.00/1M',
              completionPrice: '$5.00/1M',
              noTraining: true,
              zdr: true,
              safetyRetention: true,
              openRouterRequired: false,
              inferenceRegions: ['eu'],
            },
          ],
        },
      ],
    });
  });
});

/**
 * The app shell's session cookie only covers `/app-shell`, so its pages cannot
 * read the REST model routes that authenticate with the web session. They read
 * this procedure through `/app-shell/api/trpc` instead, which is why it has to
 * answer both a personal and an organization caller, and why the organization
 * branch owes the same membership gate as
 * `organizations.settings.listAvailableModels`.
 */
describe('modelsRouter.selectorList', () => {
  it('checks a provider-qualified saved model without rewriting the catalog', async () => {
    const catalog = { data: [{ id: 'test/replacement' }] };
    mockGetPersonalModelList.mockResolvedValue(catalog);
    await expect(
      caller().selectorList({ cloudAgentSelectedModel: 'kilo/test/replacement' })
    ).resolves.toEqual({ ...catalog, cloudAgentModelAvailable: true });
  });

  it('reports a missing saved model against the owning organization catalog', async () => {
    mockLoadAvailableModelsForOrganization.mockResolvedValue(ORGANIZATION_LIST);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        caller().selectorList({
          organizationId: ORGANIZATION_ID,
          cloudAgentSelectedModel: 'kilo/personal',
        })
      ).resolves.toEqual({ ...ORGANIZATION_LIST, cloudAgentModelAvailable: false });
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'cloud_agent_composer_model_unavailable',
          organizationPresent: true,
        })
      );
      expect(mockGetPersonalModelList).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('logs a catalog lookup failure separately from an unavailable model', async () => {
    mockGetPersonalModelList.mockRejectedValue(new Error('test catalog failure'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        caller().selectorList({ cloudAgentSelectedModel: 'kilo/personal' })
      ).rejects.toThrow('test catalog failure');
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'cloud_agent_composer_catalog_failed',
          organizationPresent: false,
        })
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('answers a personal caller with their own catalog', async () => {
    mockGetPersonalModelList.mockResolvedValue(PERSONAL_LIST);

    const result = await caller().selectorList({});

    expect(result).toEqual(PERSONAL_LIST);
    expect(mockGetPersonalModelList).toHaveBeenCalledWith({
      user: { id: 'models-router-test-user' },
      countryCode: null,
      fromDb: undefined,
    });
    expect(mockResolveOrganizationAccess).not.toHaveBeenCalled();
  });

  it('answers an organization member with the requested audience', async () => {
    mockLoadAvailableModelsForOrganization.mockResolvedValue(ORGANIZATION_LIST);

    const result = await caller().selectorList({
      organizationId: ORGANIZATION_ID,
      audience: 'shared_services',
    });

    expect(mockResolveOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ id: 'models-router-test-user' }) }),
      ORGANIZATION_ID
    );
    expect(mockLoadAvailableModelsForOrganization).toHaveBeenCalledWith({
      userId: 'models-router-test-user',
      organizationId: ORGANIZATION_ID,
      audience: 'shared_services',
      headersList: expect.any(Headers),
      fromDb: undefined,
    });
    expect(result).toEqual(ORGANIZATION_LIST);
  });

  it('defaults the audience to member', async () => {
    mockLoadAvailableModelsForOrganization.mockResolvedValue(ORGANIZATION_LIST);

    await caller().selectorList({ organizationId: ORGANIZATION_ID });

    expect(mockLoadAvailableModelsForOrganization).toHaveBeenCalledWith(
      expect.objectContaining({ audience: 'member' })
    );
  });

  it('refuses an organization the caller does not belong to, before reading models', async () => {
    mockResolveOrganizationAccess.mockRejectedValue(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      })
    );

    await expect(caller().selectorList({ organizationId: ORGANIZATION_ID })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockLoadAvailableModelsForOrganization).not.toHaveBeenCalled();
  });
});

const benchmark = {
  model_name: 'Stats model',
  provider: 'Provider',
  risk_score: 0,
  bias_score: null,
  ingestedAt: '2026-08-27T00:00:00.000Z',
  evaluatedAt: null,
};
const published = {
  ...benchmark,
  lastCheckedAt: benchmark.ingestedAt,
  staleAfter: '2026-08-28T02:00:00.000Z',
  freshness: 'fresh',
};
const siblings = {
  artificialAnalysis: { codingIndex: 75 },
  preserved: true,
};

function statsEntry(
  slug: string,
  overrides: Partial<ModelStats> = {}
): {
  stat: ModelStats;
  verification: unknown;
} {
  return {
    stat: {
      id: `${slug}-id`,
      slug,
      openrouterId: `provider/${slug}`,
      name: slug,
      isActive: true,
      isStealth: false,
      isFeatured: false,
      isRecommended: false,
      codingIndex: '75',
      benchmarks: { ...siblings, enkrypt: benchmark },
      openrouterData: { name: 'Raw name', enkrypt: published },
      ...overrides,
    } as ModelStats,
    verification: undefined,
  };
}

function statsSnapshot(
  entries: ReturnType<typeof statsEntry>[],
  overrides: { observedAt?: number; customLlmIds?: Set<string> } = {}
) {
  return {
    entries,
    observedAt: overrides.observedAt ?? Date.now(),
    generation: 0,
    customLlmIds: overrides.customLlmIds ?? new Set<string>(),
  };
}

describe('modelsRouter.defaults', () => {
  it('returns the app default model IDs', async () => {
    await expect(caller().defaults()).resolves.toEqual({
      defaultModel: KILO_AUTO_EFFICIENT_MODEL.id,
      defaultFreeModel: KILO_AUTO_FREE_MODEL.id,
    });
  });
});

describe('modelsRouter.stats', () => {
  it('lists only active rows in database order with sanitized published scores', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(benchmark.ingestedAt));
    const entries = [
      statsEntry('active'),
      statsEntry('inactive', { isActive: false }),
      statsEntry('stealth', { isStealth: true }),
      statsEntry('custom', { openrouterId: 'acme/custom' }),
    ];
    const snapshot = statsSnapshot(entries, { customLlmIds: new Set(['acme/custom']) });
    mockGetModelStatsSnapshot.mockResolvedValue(snapshot);

    const result = (await caller().stats()) as PublishedModelStat[];

    expect(mockGetModelStatsSnapshot).toHaveBeenCalledWith({ fromDb: undefined });
    expect(result.map(stat => stat.slug)).toEqual(['active', 'stealth', 'custom']);
    expect(result[0]?.benchmarks).toEqual({ ...siblings, enkrypt: published });
    expect(result[1]?.benchmarks).toEqual(siblings);
    expect(result[2]?.benchmarks).toEqual(siblings);
    for (const stat of result) {
      expect(stat.openrouterData).not.toHaveProperty('enkrypt');
    }
    expect(entries[0]?.stat.openrouterData).toHaveProperty('enkrypt');
    jest.restoreAllMocks();
  });

  it('lists every active model when slug is omitted from an input object', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(benchmark.ingestedAt));
    const entries = [statsEntry('active'), statsEntry('inactive', { isActive: false })];
    mockGetModelStatsSnapshot.mockResolvedValue(statsSnapshot(entries));

    const result = (await caller().stats({})) as PublishedModelStat[];

    expect(result.map(stat => stat.slug)).toEqual(['active']);
    jest.restoreAllMocks();
  });

  it('withholds scores from an expired snapshot while returning active metadata', async () => {
    const now = Date.parse(benchmark.ingestedAt);
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const entries = [statsEntry('active')];
    mockGetModelStatsSnapshot.mockResolvedValue(
      statsSnapshot(entries, { observedAt: now - 5 * 60 * 1000 })
    );

    const [stat] = (await caller().stats()) as PublishedModelStat[];

    expect(stat?.benchmarks).toEqual(siblings);
    expect(stat?.openrouterData).not.toHaveProperty('enkrypt');
    jest.restoreAllMocks();
  });

  it('returns an inactive model on a slug read with its scores withheld', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(benchmark.ingestedAt));
    const entries = [statsEntry('inactive', { isActive: false })];
    mockGetModelStatsSnapshot.mockResolvedValue(statsSnapshot(entries));

    const stat = (await caller().stats({ slug: 'inactive' })) as PublishedModelStat;

    expect(stat).toMatchObject({ slug: 'inactive', isActive: false });
    expect(stat.benchmarks).toEqual(siblings);
    expect(stat.openrouterData).not.toHaveProperty('enkrypt');
    jest.restoreAllMocks();
  });

  it('rejects a missing slug with NOT_FOUND', async () => {
    mockGetModelStatsSnapshot.mockResolvedValue(statsSnapshot([]));

    await expect(caller().stats({ slug: 'absent' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Model with slug "absent" not found',
    });
  });

  it.each(['', '   '])('rejects empty slug %j with BAD_REQUEST', async slug => {
    await expect(caller().stats({ slug })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockGetModelStatsSnapshot).not.toHaveBeenCalled();
  });

  it('propagates a snapshot load failure', async () => {
    mockGetModelStatsSnapshot.mockRejectedValue(new Error('stats unavailable'));

    await expect(caller().stats()).rejects.toThrow('stats unavailable');
  });
});
