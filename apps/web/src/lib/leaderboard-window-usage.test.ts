import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { cleanupDbForTest, readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  LEADERBOARD_WINDOW_USAGE_GENERATION_REDIS_KEY,
  LEADERBOARD_WINDOW_USAGE_REDIS_KEY,
} from '@kilocode/web-shared/lib/redis-keys';
import { insertLeaderboardUsage, utcDaysAgo } from '@/tests/helpers/leaderboard-usage.helper';
import type * as LeaderboardWindowUsageModule from '@/lib/leaderboard-window-usage';
import type * as LeaderboardModelProviderUsageReportModule from '@/lib/public-reports/leaderboard-model-provider-usage';
import type * as LeaderboardModelUsageReportModule from '@/lib/public-reports/leaderboard-model-usage';
import type * as UtilsServerModule from '@kilocode/web-shared/lib/utils.server';

type MockRedisState = {
  store: Map<string, string>;
  expirations: Map<string, number>;
  failures: { get?: Error; set?: Error; del?: Error };
  client: {
    get: (key: string) => Promise<string | null>;
    set: (key: string, value: string, options?: { ex?: number }) => Promise<string>;
    del: (key: string) => Promise<number>;
  };
  getRedisClient: () => Promise<MockRedisState['client']>;
};

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const globalState = globalThis as typeof globalThis & {
    __leaderboardWindowUsageRedisMock?: MockRedisState;
  };
  const existing = globalState.__leaderboardWindowUsageRedisMock;
  if (existing) {
    return { getRedisClient: existing.getRedisClient };
  }
  const store = new Map<string, string>();
  const expirations = new Map<string, number>();
  const failures: MockRedisState['failures'] = {};
  const client = {
    get: jest.fn(async (key: string) => {
      if (failures.get) throw failures.get;
      return store.get(key) ?? null;
    }),
    set: jest.fn(async (key: string, value: string, options?: { ex?: number }) => {
      if (failures.set) throw failures.set;
      store.set(key, value);
      if (options?.ex !== undefined) expirations.set(key, options.ex);
      return 'OK';
    }),
    del: jest.fn(async (key: string) => {
      if (failures.del) throw failures.del;
      expirations.delete(key);
      return store.delete(key) ? 1 : 0;
    }),
  };
  const state: MockRedisState = {
    store,
    expirations,
    failures,
    client,
    getRedisClient: jest.fn(async () => client),
  };
  globalState.__leaderboardWindowUsageRedisMock = state;
  return { getRedisClient: state.getRedisClient };
});

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  warnExceptInTest: jest.fn(),
}));

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

// This repo's transform does not hoist `jest.mock` above the static imports, so
// the mocked modules and the module under test are required here, after the
// mocks are registered.
const { warnExceptInTest } = jest.requireMock<typeof UtilsServerModule>(
  '@kilocode/web-shared/lib/utils.server'
);
const {
  cachedWindowUsageSchema,
  invalidateLeaderboardWindowUsageCache,
  LEADERBOARD_MODEL_USAGE_MODES,
  LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS,
  loadLeaderboardWindowUsage,
} = jest.requireActual<typeof LeaderboardWindowUsageModule>('@/lib/leaderboard-window-usage');
const { leaderboardModelProviderUsageReport } = jest.requireActual<
  typeof LeaderboardModelProviderUsageReportModule
>('@/lib/public-reports/leaderboard-model-provider-usage');
const { leaderboardModelUsageReport, modelUsageSchema } = jest.requireActual<
  typeof LeaderboardModelUsageReportModule
>('@/lib/public-reports/leaderboard-model-usage');

function getMockRedisState(): MockRedisState {
  const state = (
    globalThis as typeof globalThis & {
      __leaderboardWindowUsageRedisMock?: MockRedisState;
    }
  ).__leaderboardWindowUsageRedisMock;
  if (!state) throw new Error('Redis test double was not initialized');
  return state;
}

const redis = getMockRedisState();

function collectSqlStrings(value: unknown, seen = new WeakSet<object>()): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(item => collectSqlStrings(item, seen));
  if (value && typeof value === 'object') {
    if (seen.has(value)) return [];
    seen.add(value);
    return Object.values(value as Record<string, unknown>).flatMap(item =>
      collectSqlStrings(item, seen)
    );
  }
  return [];
}

function usageScanSql(spy: { mock: { calls: readonly unknown[][] } }): string[] {
  return spy.mock.calls
    .map(call => collectSqlStrings(call[0]).join(' '))
    .filter(sqlText => sqlText.includes('from usage_daily'));
}

const yesterday = utcDaysAgo(1);

function storedPayload() {
  const raw = redis.store.get(LEADERBOARD_WINDOW_USAGE_REDIS_KEY);
  if (raw === undefined) throw new Error('Expected cached window usage in Redis');
  return cachedWindowUsageSchema.parse(JSON.parse(raw));
}

function expectOnlyErrorNameLogged(errorTypeName: string, secretMessage: string): void {
  const calls = jest.mocked(warnExceptInTest).mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  for (const [message] of calls) {
    expect(String(message)).toContain(errorTypeName);
    expect(String(message)).not.toContain(secretMessage);
  }
}

describe('leaderboard window usage', () => {
  beforeEach(async () => {
    redis.store.clear();
    redis.expirations.clear();
    delete redis.failures.get;
    delete redis.failures.set;
    delete redis.failures.del;
    await invalidateLeaderboardWindowUsageCache();
    await cleanupDbForTest();
    jest.clearAllMocks();
  });

  afterEach(async () => {
    await invalidateLeaderboardWindowUsageCache();
    jest.restoreAllMocks();
  });

  test('public model usage schema accepts every canonical usage mode and null', () => {
    const rows = [...LEADERBOARD_MODEL_USAGE_MODES, null].map(mode => ({
      usageDate: '2026-01-01',
      model: 'model',
      mode,
      tokens: 1,
    }));

    expect(modelUsageSchema.parse(rows)).toEqual(rows);
  });

  test('serves cached window usage within the TTL, refreshes after it expires, and clears on invalidation', async () => {
    await insertLeaderboardUsage([{}]);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const executeSpy = jest.spyOn(readDb, 'execute');

    const first = await loadLeaderboardWindowUsage();
    expect(first.modelProviderRows).toHaveLength(1);
    expect(usageScanSql(executeSpy)).toHaveLength(1);

    now.mockReturnValue(1_000_000 + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS - 1);
    await expect(loadLeaderboardWindowUsage()).resolves.toEqual(first);
    expect(usageScanSql(executeSpy)).toHaveLength(1);

    now.mockReturnValue(1_000_000 + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS);
    await expect(loadLeaderboardWindowUsage()).resolves.toEqual(first);
    expect(usageScanSql(executeSpy)).toHaveLength(2);

    await invalidateLeaderboardWindowUsageCache();
    await expect(loadLeaderboardWindowUsage()).resolves.toEqual(first);
    expect(usageScanSql(executeSpy)).toHaveLength(3);
  });

  test('coalesces concurrent window usage loads into one scan', async () => {
    const pending = Promise.withResolvers<{ rows: unknown[] }>();
    const executeSpy = jest
      .spyOn(readDb, 'execute')
      .mockImplementation((() => pending.promise) as unknown as typeof readDb.execute);

    const first = loadLeaderboardWindowUsage();
    const second = loadLeaderboardWindowUsage();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(executeSpy).toHaveBeenCalledTimes(1);

    pending.resolve({
      rows: [
        {
          report: 'model_provider',
          model: 'acme/model',
          provider: 'particle',
          usage_date: null,
          mode: null,
          sum_cost: 0,
          sum_tokens: 12_000_000,
          sum_input_tokens: 10_000_000,
          sum_cache_hit_tokens: 0,
          sum_request_count: 100,
          sum_error_count: 0,
          served_model: null,
        },
      ],
    });

    const [left, right] = await Promise.all([first, second]);
    expect(right).toEqual(left);
    expect(left.modelProviderRows).toHaveLength(1);
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  test('loads both leaderboard reports from one shared usage_daily scan', async () => {
    await insertLeaderboardUsage([
      { requested_model: 'acme/model', inference_provider: 'particle' },
      {
        requested_model: 'acme/byok-model',
        inference_provider: 'particle',
        is_user_byok: true,
      },
      { requested_model: 'acme/mercury-edit', inference_provider: 'particle' },
      {
        requested_model: 'acme/output-only',
        inference_provider: 'particle',
        input_tokens: 0,
        output_tokens: 12_000_000,
      },
      { requested_model: 'acme/private-model', provider: 'custom' },
    ]);
    const executeSpy = jest.spyOn(readDb, 'execute');

    const providerUsage = await leaderboardModelProviderUsageReport.loader.loadCached();
    const modelUsage = await leaderboardModelUsageReport.loader.loadCached();

    expect(providerUsage).toEqual([
      {
        model: 'model',
        provider: 'Particle AI',
        sumTokens: 12_000_000,
        costPerRequest: 0,
        costPerMillionTokens: 0,
        cacheRatio: 0,
        errorRate: 0,
        percentageOfModel: 100,
      },
      {
        model: 'output-only',
        provider: 'Particle AI',
        sumTokens: 12_000_000,
        costPerRequest: 0,
        costPerMillionTokens: 0,
        cacheRatio: 0,
        errorRate: 0,
        percentageOfModel: 100,
      },
    ]);
    expect(modelUsage).toEqual([
      { usageDate: yesterday, model: 'byok-model', mode: 'code', tokens: 12_000_000 },
      { usageDate: yesterday, model: 'mercury-edit', mode: 'code', tokens: 12_000_000 },
      { usageDate: yesterday, model: 'model', mode: 'code', tokens: 12_000_000 },
    ]);
    expect(usageScanSql(executeSpy)).toHaveLength(1);
  });

  test('shares cached window usage across cold isolates through Redis', async () => {
    await insertLeaderboardUsage([{}]);
    const first = await loadLeaderboardWindowUsage();
    expect(redis.store.has(LEADERBOARD_WINDOW_USAGE_REDIS_KEY)).toBe(true);
    expect(redis.expirations.get(LEADERBOARD_WINDOW_USAGE_REDIS_KEY)).toBe(
      LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS / 1000
    );
    expect(storedPayload().modelProviderRows).toEqual(first.modelProviderRows);

    await jest.isolateModulesAsync(async () => {
      const freshDrizzle = await import('@kilocode/web-shared/lib/drizzle');
      const freshLeaderboard = await import('@/lib/leaderboard-window-usage');
      const freshExecuteSpy = jest.spyOn(freshDrizzle.readDb, 'execute');
      try {
        await expect(freshLeaderboard.loadLeaderboardWindowUsage()).resolves.toEqual(first);
        expect(usageScanSql(freshExecuteSpy)).toHaveLength(0);
      } finally {
        freshExecuteSpy.mockRestore();
        await freshDrizzle.closeAllDrizzleConnections();
      }
    });
  });

  test('an invalidated in-flight refresh does not repopulate the shared Redis cache', async () => {
    await insertLeaderboardUsage([{}]);
    const pending = Promise.withResolvers<{ rows: unknown[] }>();
    const executeSpy = jest
      .spyOn(readDb, 'execute')
      .mockImplementationOnce((() => pending.promise) as unknown as typeof readDb.execute);

    const load = loadLeaderboardWindowUsage();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(executeSpy).toHaveBeenCalledTimes(1);

    await invalidateLeaderboardWindowUsageCache();
    expect(redis.store.get(LEADERBOARD_WINDOW_USAGE_GENERATION_REDIS_KEY)).toBeDefined();

    pending.resolve({
      rows: [
        {
          report: 'model_provider',
          model: 'stale/model',
          provider: 'particle',
          usage_date: null,
          mode: null,
          sum_cost: 0,
          sum_tokens: 12_000_000,
          sum_input_tokens: 10_000_000,
          sum_cache_hit_tokens: 0,
          sum_request_count: 100,
          sum_error_count: 0,
          served_model: null,
        },
      ],
    });

    const stale = await load;
    expect(stale.modelProviderRows[0]?.model).toBe('stale/model');
    expect(redis.store.has(LEADERBOARD_WINDOW_USAGE_REDIS_KEY)).toBe(false);

    const refreshed = await loadLeaderboardWindowUsage();
    expect(usageScanSql(executeSpy)).toHaveLength(2);
    expect(refreshed.modelProviderRows[0]?.model).toBe('acme/model');
    expect(storedPayload().modelProviderRows).toEqual(refreshed.modelProviderRows);
  });

  test('treats an expired shared Redis entry as a miss and refreshes it', async () => {
    await insertLeaderboardUsage([{}]);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const first = await loadLeaderboardWindowUsage();
    const executeSpy = jest.spyOn(readDb, 'execute');

    await jest.isolateModulesAsync(async () => {
      const freshDrizzle = await import('@kilocode/web-shared/lib/drizzle');
      const freshLeaderboard = await import('@/lib/leaderboard-window-usage');
      const freshExecuteSpy = jest.spyOn(freshDrizzle.readDb, 'execute');
      try {
        now.mockReturnValue(1_000_000 + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS);
        await expect(freshLeaderboard.loadLeaderboardWindowUsage()).resolves.toEqual(first);
        expect(usageScanSql(freshExecuteSpy)).toHaveLength(1);
        expect(redis.expirations.get(LEADERBOARD_WINDOW_USAGE_REDIS_KEY)).toBe(
          LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS / 1000
        );
      } finally {
        freshExecuteSpy.mockRestore();
        await freshDrizzle.closeAllDrizzleConnections();
      }
    });
    expect(usageScanSql(executeSpy)).toHaveLength(0);
  });

  test.each([
    ['malformed JSON', '{not json'],
    [
      'schema-invalid payload',
      JSON.stringify({
        expiresAt: Date.now() + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS,
        modelProviderRows: [{ model: 'acme/model', sum_tokens: 'not-a-number' }],
        modelUsageRows: [],
      }),
    ],
    [
      'empty payload',
      JSON.stringify({
        expiresAt: Date.now() + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS,
        modelProviderRows: [],
        modelUsageRows: [],
      }),
    ],
  ])('recovers from a %s shared Redis entry', async (_label, payload) => {
    redis.store.set(LEADERBOARD_WINDOW_USAGE_REDIS_KEY, payload);
    await insertLeaderboardUsage([{}]);
    const executeSpy = jest.spyOn(readDb, 'execute');

    const usage = await loadLeaderboardWindowUsage();
    expect(usage.modelProviderRows).toHaveLength(1);
    expect(usageScanSql(executeSpy)).toHaveLength(1);
    expect(redis.client.del).toHaveBeenCalledWith(LEADERBOARD_WINDOW_USAGE_REDIS_KEY);
    expect(storedPayload().modelProviderRows).toEqual(usage.modelProviderRows);
  });

  test('fails open to PostgreSQL when Redis reads fail', async () => {
    redis.failures.get = new Error('secret-read-message');
    await insertLeaderboardUsage([{}]);
    const executeSpy = jest.spyOn(readDb, 'execute');

    const usage = await loadLeaderboardWindowUsage();
    expect(usage.modelProviderRows).toHaveLength(1);
    expect(usageScanSql(executeSpy)).toHaveLength(1);
    expect(storedPayload().modelProviderRows).toEqual(usage.modelProviderRows);
    expectOnlyErrorNameLogged('Error', 'secret-read-message');
  });

  test('fails open to PostgreSQL when Redis writes fail', async () => {
    redis.failures.set = new Error('secret-write-message');
    await insertLeaderboardUsage([{}]);
    const executeSpy = jest.spyOn(readDb, 'execute');

    const usage = await loadLeaderboardWindowUsage();
    expect(usage.modelProviderRows).toHaveLength(1);
    expect(usageScanSql(executeSpy)).toHaveLength(1);
    expect(redis.store.has(LEADERBOARD_WINDOW_USAGE_REDIS_KEY)).toBe(false);
    expectOnlyErrorNameLogged('Error', 'secret-write-message');
  });

  test('explicit invalidation deletes the shared Redis entry and forces a rescan', async () => {
    await insertLeaderboardUsage([{}]);
    const executeSpy = jest.spyOn(readDb, 'execute');
    await loadLeaderboardWindowUsage();
    expect(redis.store.has(LEADERBOARD_WINDOW_USAGE_REDIS_KEY)).toBe(true);
    expect(usageScanSql(executeSpy)).toHaveLength(1);

    await invalidateLeaderboardWindowUsageCache();
    expect(redis.store.has(LEADERBOARD_WINDOW_USAGE_REDIS_KEY)).toBe(false);

    await loadLeaderboardWindowUsage();
    expect(usageScanSql(executeSpy)).toHaveLength(2);
  });

  test('explicit invalidation fails open when Redis deletes fail', async () => {
    redis.store.set(LEADERBOARD_WINDOW_USAGE_REDIS_KEY, 'stale');
    redis.failures.del = new Error('secret-invalidate-message');

    await expect(invalidateLeaderboardWindowUsageCache()).resolves.toBeUndefined();
    expectOnlyErrorNameLogged('Error', 'secret-invalidate-message');
  });
});
