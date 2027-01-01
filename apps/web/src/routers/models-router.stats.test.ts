/**
 * @jest-environment node
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ModelStats } from '@kilocode/db/schema';
import type { EnkryptBenchmark } from '@kilocode/db/schema-types';
import {
  KILO_AUTO_EFFICIENT_MODEL,
  KILO_AUTO_FREE_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import type { modelsRouter as ModelsRouter } from './models-router';
import type { createCallerFactory as CreateCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type * as Cache from '@kilocode/web-shared/lib/model-stats/model-stats-cache';

const mockGetModelStatsSnapshot =
  jest.fn<(...args: unknown[]) => Promise<Cache.ModelStatsSnapshot>>();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@kilocode/web-shared/lib/model-stats/model-stats-cache', () => {
  const actual = jest.requireActual<typeof Cache>(
    '@kilocode/web-shared/lib/model-stats/model-stats-cache'
  );
  return {
    ...actual,
    getModelStatsSnapshot: (...args: unknown[]) => mockGetModelStatsSnapshot(...args),
  };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getEnhancedOpenRouterModels: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/preferred-models', () => ({
  getPreferredModels: jest.fn(async () => []),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-pricing-config', () => ({
  getCustomPricingConfig: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/country-deny-list', () => ({
  requestCountryCode: jest.fn(() => null),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/handlers/models', () => ({
  getPersonalModelList: jest.fn(),
}));
jest.mock(
  '@kilocode/web-shared/routers/organizations/organization-available-models-procedure',
  () => ({ loadAvailableModelsForOrganization: jest.fn() })
);
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  assertSignedOrganizationScope: jest.fn(),
  resolveOrganizationAccess: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-models', () => ({
  addAutoRoutingModels: jest.fn(),
}));
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server',
  () => ({ getModelsByProviderSnapshot: jest.fn() })
);

let modelsRouter: typeof ModelsRouter;
let createCallerFactory: typeof CreateCallerFactory;

const benchmark: EnkryptBenchmark = {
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
  kiloBench: { overallScore: 0.7, evals: {} },
};
let entries: Cache.ModelStatsCacheEntry[];

function entry(
  overrides: Partial<ModelStats> = {},
  verification?: unknown
): Cache.ModelStatsCacheEntry {
  return {
    stat: {
      id: 'model-id',
      slug: 'model',
      openrouterId: 'provider/model',
      name: 'Model',
      isActive: true,
      isStealth: false,
      isFeatured: true,
      isRecommended: true,
      codingIndex: '75',
      benchmarks: { ...siblings, enkrypt: benchmark },
      openrouterData: {
        name: 'Raw name',
        enkrypt: published,
      },
      ...overrides,
    } as ModelStats,
    verification,
  };
}

beforeAll(async () => {
  [{ modelsRouter }, { createCallerFactory }] = await Promise.all([
    import('./models-router'),
    import('@kilocode/web-shared/lib/trpc/init'),
  ]);
});

beforeEach(() => {
  entries = [entry()];
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(benchmark.ingestedAt));
  mockGetModelStatsSnapshot.mockReset().mockImplementation(async () => ({
    entries,
    observedAt: Date.now(),
    generation: 0,
    customLlmIds: new Set(['acme/stats-router']),
  }));
});

afterEach(() => {
  jest.restoreAllMocks();
});

// No user, session, or tenant is needed by these public read procedures.
function caller() {
  return createCallerFactory(modelsRouter)({} as TRPCContext);
}

describe('modelsRouter.defaults', () => {
  it('returns the same default model IDs as /api/defaults without loading a snapshot', async () => {
    await expect(caller().defaults()).resolves.toEqual({
      defaultModel: KILO_AUTO_EFFICIENT_MODEL.id,
      defaultFreeModel: KILO_AUTO_FREE_MODEL.id,
    });
    expect(mockGetModelStatsSnapshot).not.toHaveBeenCalled();
  });
});

describe('modelsRouter.stats', () => {
  it('returns only active published stats in snapshot order', async () => {
    entries = [
      entry({ id: 'active-first', slug: 'active-first' }),
      entry({ id: 'inactive', slug: 'inactive', isActive: false }),
      entry({ id: 'active-second', slug: 'active-second', codingIndex: '90' }),
      entry({ id: 'active-null', slug: 'active-null', isActive: null }),
    ];

    const data = await caller().stats();

    expect(data.map(stat => stat.id)).toEqual(['active-first', 'active-second']);
    expect(data[0].benchmarks).toEqual({ ...siblings, enkrypt: published });
    expect(data[0].openrouterData).toEqual({ name: 'Raw name' });
    expect(data[0].openrouterData).not.toHaveProperty('enkrypt');
  });

  it.each([
    { isStealth: true },
    { openrouterId: 'acme/stats-router' },
    {
      benchmarks: {
        ...siblings,
        enkrypt: { ...benchmark, ingestedAt: 'invalid' },
      },
    },
  ])('withholds stored enkrypt data and cache metadata for %j', async overrides => {
    entries = [entry(overrides)];
    const [model] = await caller().stats();

    expect(model.benchmarks).toEqual(siblings);
    expect(model.openrouterData).not.toHaveProperty('enkrypt');
    for (const field of ['verification', 'scoreHash', 'observedAt', 'generation', 'entries']) {
      expect(JSON.stringify(model)).not.toContain(field);
    }
  });

  it('rejects a cold snapshot load failure instead of returning an empty list', async () => {
    mockGetModelStatsSnapshot.mockRejectedValue(new Error('unavailable'));
    await expect(caller().stats()).rejects.toThrow('unavailable');
  });
});

describe('modelsRouter.statsBySlug', () => {
  it('returns published enkrypt benchmarks for an eligible active model', async () => {
    entries = [entry({ id: 'active', slug: 'model' })];

    const data = await caller().statsBySlug({ slug: 'model' });

    expect(data.id).toBe('active');
    expect(data.isActive).toBe(true);
    expect(data.benchmarks).toEqual({ ...siblings, enkrypt: published });
    expect(data.openrouterData).toEqual({ name: 'Raw name' });
    expect(data.openrouterData).not.toHaveProperty('enkrypt');
  });

  it('finds the exact slug without active filtering', async () => {
    entries = [
      entry({ id: 'prefix', slug: 'model-extra' }),
      entry({ id: 'inactive', slug: 'model', isActive: false }),
    ];

    const data = await caller().statsBySlug({ slug: 'model' });

    expect(data.id).toBe('inactive');
    expect(data.isActive).toBe(false);
    expect(data.benchmarks).toEqual(siblings);
  });

  it('throws NOT_FOUND for a missing slug', async () => {
    await expect(caller().statsBySlug({ slug: 'absent' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Model with slug "absent" not found',
    });
  });

  it.each(['', '   ', 'a'.repeat(201)])('rejects an invalid slug %j before loading', async slug => {
    await expect(caller().statsBySlug({ slug })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockGetModelStatsSnapshot).not.toHaveBeenCalled();
  });

  it.each([
    { isStealth: true },
    { isActive: false },
    { openrouterId: 'acme/stats-router' },
    {
      benchmarks: {
        ...siblings,
        enkrypt: { ...benchmark, ingestedAt: '2026-08-27T00:00:00.001Z' },
      },
    },
  ])('retains detail access but withholds stored enkrypt data for %j', async overrides => {
    entries = [entry(overrides)];
    const data = await caller().statsBySlug({ slug: 'model' });

    expect(data.benchmarks).toEqual(siblings);
    expect(data.openrouterData).not.toHaveProperty('enkrypt');
    for (const field of ['verification', 'scoreHash', 'observedAt', 'generation', 'entries']) {
      expect(JSON.stringify(data)).not.toContain(field);
    }
  });

  it('rejects a cold snapshot load failure', async () => {
    mockGetModelStatsSnapshot.mockRejectedValue(new Error('unavailable'));
    await expect(caller().statsBySlug({ slug: 'model' })).rejects.toThrow('unavailable');
  });
});
