import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { cleanupDbForTest, readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  LEADERBOARD_WINDOW_USAGE_REDIS_KEY,
  LEADERBOARD_WINDOW_USAGE_WATERMARK_REDIS_KEY,
} from '@kilocode/web-shared/lib/redis-keys';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { insertLeaderboardUsage, utcDaysAgo } from '@/tests/helpers/leaderboard-usage.helper';
import {
  invalidateLeaderboardWindowUsageCache,
  LEADERBOARD_MODEL_USAGE_MODES,
  LEADERBOARD_WINDOW_USAGE_CACHE_MAX_BYTES,
  LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS,
  loadLeaderboardWindowUsage,
} from '@/lib/leaderboard-window-usage';
import { leaderboardModelProviderUsageReport } from '@/lib/public-reports/leaderboard-model-provider-usage';
import {
  leaderboardModelUsageReport,
  modelUsageSchema,
} from '@/lib/public-reports/leaderboard-model-usage';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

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
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/utils.server'),
  warnExceptInTest: jest.fn(),
}));

function getMockRedisState(): MockRedisState {
  const state = (
    globalThis as typeof globalThis & {
      __leaderboardWindowUsageRedisMock?: MockRedisState;
    }
  ).__leaderboardWindowUsageRedisMock;
  if (!state) throw new Error('Redis test double was not initialized');
  return state;
}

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
const redis = getMockRedisState();

function warningMessages(): string[] {
  return jest.mocked(warnExceptInTest).mock.calls.map(([message]) => String(message));
}

describe('leaderboard window usage', () => {
  beforeEach(async () => {
    delete redis.failures.get;
    delete redis.failures.set;
    delete redis.failures.del;
    jest.clearAllMocks();
    await invalidateLeaderboardWindowUsageCache();
    redis.store.clear();
    redis.expirations.clear();
    jest.clearAllMocks();
    await cleanupDbForTest();
  });

  afterEach(async () => {
    delete redis.failures.get;
    delete redis.failures.set;
    delete redis.failures.del;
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

  test('serves a shared Redis entry only for its remaining TTL', async () => {
    await insertLeaderboardUsage([{}]);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const first = await loadLeaderboardWindowUsage();

    now.mockReturnValue(1_000_000 + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS - 10_000);
    await jest.isolateModulesAsync(async () => {
      const freshDrizzle = await import('@kilocode/web-shared/lib/drizzle');
      const freshLeaderboard = await import('@/lib/leaderboard-window-usage');
      const freshExecuteSpy = jest.spyOn(freshDrizzle.readDb, 'execute');
      try {
        await expect(freshLeaderboard.loadLeaderboardWindowUsage()).resolves.toEqual(first);
        expect(usageScanSql(freshExecuteSpy)).toHaveLength(0);

        now.mockReturnValue(1_000_000 + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS - 1);
        await expect(freshLeaderboard.loadLeaderboardWindowUsage()).resolves.toEqual(first);
        expect(usageScanSql(freshExecuteSpy)).toHaveLength(0);

        now.mockReturnValue(1_000_000 + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS);
        await expect(freshLeaderboard.loadLeaderboardWindowUsage()).resolves.toEqual(first);
        expect(usageScanSql(freshExecuteSpy)).toHaveLength(1);
      } finally {
        freshExecuteSpy.mockRestore();
        await freshDrizzle.closeAllDrizzleConnections();
      }
    });
  });

  test('ignores a shared Redis entry whose watermark was rotated by invalidation', async () => {
    await insertLeaderboardUsage([{}]);
    const first = await loadLeaderboardWindowUsage();
    const stored = JSON.parse(redis.store.get(LEADERBOARD_WINDOW_USAGE_REDIS_KEY)!);

    await invalidateLeaderboardWindowUsageCache();
    redis.store.set(LEADERBOARD_WINDOW_USAGE_REDIS_KEY, JSON.stringify(stored));
    const executeSpy = jest.spyOn(readDb, 'execute');

    await expect(loadLeaderboardWindowUsage()).resolves.toEqual(first);
    expect(usageScanSql(executeSpy)).toHaveLength(1);
  });

  test('caps a shared entry with a far-future expiry at the cache TTL', async () => {
    await insertLeaderboardUsage([{ requested_model: 'acme/db-model' }]);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    redis.store.set(LEADERBOARD_WINDOW_USAGE_WATERMARK_REDIS_KEY, 'w1');
    redis.store.set(
      LEADERBOARD_WINDOW_USAGE_REDIS_KEY,
      JSON.stringify({
        expiresAt: 1_000_000 + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS * 100,
        watermark: 'w1',
        modelProviderRows: [
          {
            model: 'acme/shared-model',
            provider: 'particle',
            sum_cost: 0,
            sum_tokens: 12_000_000,
            sum_input_tokens: 10_000_000,
            sum_cache_hit_tokens: 0,
            sum_request_count: 100,
            sum_error_count: 0,
            served_model: null,
          },
        ],
        modelUsageRows: [],
      })
    );

    await jest.isolateModulesAsync(async () => {
      const freshDrizzle = await import('@kilocode/web-shared/lib/drizzle');
      const freshLeaderboard = await import('@/lib/leaderboard-window-usage');
      const freshExecuteSpy = jest.spyOn(freshDrizzle.readDb, 'execute');
      try {
        const shared = await freshLeaderboard.loadLeaderboardWindowUsage();
        expect(shared.modelProviderRows[0]?.model).toBe('acme/shared-model');
        expect(usageScanSql(freshExecuteSpy)).toHaveLength(0);

        now.mockReturnValue(1_000_000 + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS - 1);
        await freshLeaderboard.loadLeaderboardWindowUsage();
        expect(usageScanSql(freshExecuteSpy)).toHaveLength(0);

        redis.store.set(LEADERBOARD_WINDOW_USAGE_WATERMARK_REDIS_KEY, 'w2');
        now.mockReturnValue(1_000_000 + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS);
        const refreshed = await freshLeaderboard.loadLeaderboardWindowUsage();
        expect(usageScanSql(freshExecuteSpy)).toHaveLength(1);
        expect(refreshed.modelProviderRows[0]?.model).toBe('acme/db-model');
      } finally {
        freshExecuteSpy.mockRestore();
        await freshDrizzle.closeAllDrizzleConnections();
      }
    });
  });

  test('does not let a scan started before invalidation repopulate the shared cache', async () => {
    const pending = Promise.withResolvers<{ rows: unknown[] }>();
    const executeSpy = jest
      .spyOn(readDb, 'execute')
      .mockImplementation((() => pending.promise) as unknown as typeof readDb.execute);

    const load = loadLeaderboardWindowUsage();
    await new Promise(resolve => setImmediate(resolve));
    expect(executeSpy).toHaveBeenCalledTimes(1);

    await invalidateLeaderboardWindowUsageCache();
    pending.resolve({
      rows: [
        {
          report: 'model_provider',
          model: 'acme/stale',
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

    await expect(load).resolves.toMatchObject({ modelProviderRows: [{ model: 'acme/stale' }] });
    expect(redis.store.has(LEADERBOARD_WINDOW_USAGE_REDIS_KEY)).toBe(false);
  });

  test('does not delete a fresher shared entry when a stale reader sees a mismatched watermark', async () => {
    const expiresAt = Date.now() + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS;
    const providerRow = (model: string) => ({
      model,
      provider: 'particle',
      sum_cost: 0,
      sum_tokens: 12_000_000,
      sum_input_tokens: 10_000_000,
      sum_cache_hit_tokens: 0,
      sum_request_count: 100,
      sum_error_count: 0,
      served_model: null,
    });
    redis.store.set(LEADERBOARD_WINDOW_USAGE_WATERMARK_REDIS_KEY, 'stale-watermark');
    redis.store.set(
      LEADERBOARD_WINDOW_USAGE_REDIS_KEY,
      JSON.stringify({
        expiresAt,
        watermark: 'stale-watermark',
        modelProviderRows: [providerRow('acme/stale-model')],
        modelUsageRows: [],
      })
    );

    const originalGet = redis.client.get;
    let watermarkReads = 0;
    redis.client.get = async key => {
      if (key === LEADERBOARD_WINDOW_USAGE_WATERMARK_REDIS_KEY) {
        watermarkReads += 1;
        if (watermarkReads === 1) {
          redis.store.set(LEADERBOARD_WINDOW_USAGE_WATERMARK_REDIS_KEY, 'fresh-watermark');
          redis.store.set(
            LEADERBOARD_WINDOW_USAGE_REDIS_KEY,
            JSON.stringify({
              expiresAt,
              watermark: 'fresh-watermark',
              modelProviderRows: [providerRow('acme/fresh-model')],
              modelUsageRows: [],
            })
          );
        }
      }
      return originalGet(key);
    };
    jest
      .spyOn(readDb, 'execute')
      .mockImplementation((() =>
        Promise.reject(new Error('database down'))) as unknown as typeof readDb.execute);
    try {
      await expect(loadLeaderboardWindowUsage()).rejects.toThrow('database down');

      const stored = JSON.parse(redis.store.get(LEADERBOARD_WINDOW_USAGE_REDIS_KEY)!);
      expect(stored.watermark).toBe('fresh-watermark');
      expect(stored.modelProviderRows[0]?.model).toBe('acme/fresh-model');
    } finally {
      redis.client.get = originalGet;
    }
  });

  test('waits for the shared delete before swapping the local cache on invalidation', async () => {
    await insertLeaderboardUsage([{ requested_model: 'acme/fresh-model' }]);

    const gate = Promise.withResolvers<void>();
    const originalDel = redis.client.del;
    const delStarted = Promise.withResolvers<void>();
    redis.client.del = async key => {
      delStarted.resolve();
      await gate.promise;
      return originalDel(key);
    };
    try {
      const invalidation = invalidateLeaderboardWindowUsageCache();
      await delStarted.promise;
      const watermark = redis.store.get(LEADERBOARD_WINDOW_USAGE_WATERMARK_REDIS_KEY)!;
      redis.store.set(
        LEADERBOARD_WINDOW_USAGE_REDIS_KEY,
        JSON.stringify({
          expiresAt: Date.now() + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS,
          watermark,
          modelProviderRows: [
            {
              model: 'stale-model',
              provider: 'particle',
              sum_cost: 0,
              sum_tokens: 12_000_000,
              sum_input_tokens: 10_000_000,
              sum_cache_hit_tokens: 0,
              sum_request_count: 100,
              sum_error_count: 0,
              served_model: null,
            },
          ],
          modelUsageRows: [],
        })
      );

      const concurrent = await loadLeaderboardWindowUsage();
      expect(concurrent.modelProviderRows[0]?.model).toBe('stale-model');

      gate.resolve();
      await invalidation;
      const after = await loadLeaderboardWindowUsage();
      expect(after.modelProviderRows[0]?.model).toBe('acme/fresh-model');
    } finally {
      redis.client.del = originalDel;
    }
  });

  test('keeps the shared entry when rotating the watermark fails during invalidation', async () => {
    await insertLeaderboardUsage([{}]);
    await loadLeaderboardWindowUsage();
    const watermark = redis.store.get(LEADERBOARD_WINDOW_USAGE_WATERMARK_REDIS_KEY);
    const cached = redis.store.get(LEADERBOARD_WINDOW_USAGE_REDIS_KEY);

    redis.failures.set = new Error('redis secret set message');
    await invalidateLeaderboardWindowUsageCache();

    expect(redis.client.del).not.toHaveBeenCalled();
    expect(redis.store.get(LEADERBOARD_WINDOW_USAGE_WATERMARK_REDIS_KEY)).toBe(watermark);
    expect(redis.store.get(LEADERBOARD_WINDOW_USAGE_REDIS_KEY)).toBe(cached);
    const messages = warningMessages().join('\n');
    expect(messages).toContain('"action":"write"');
    expect(messages).not.toContain('redis secret set message');
  });

  test('does not delete a fresher shared entry when a stale scan finishes after invalidation', async () => {
    redis.store.set(LEADERBOARD_WINDOW_USAGE_WATERMARK_REDIS_KEY, 'stale-watermark');
    const pending = Promise.withResolvers<{ rows: unknown[] }>();
    const executeSpy = jest
      .spyOn(readDb, 'execute')
      .mockImplementation((() => pending.promise) as unknown as typeof readDb.execute);

    const load = loadLeaderboardWindowUsage();
    await new Promise(resolve => setImmediate(resolve));
    expect(executeSpy).toHaveBeenCalledTimes(1);

    const originalSet = redis.client.set;
    redis.client.set = async (key, value, options) => {
      const result = await originalSet(key, value, options);
      if (key === LEADERBOARD_WINDOW_USAGE_REDIS_KEY) {
        // Simulate invalidation and a fresh scan writing a valid entry after
        // the stale scan passed its pre-write check and stored its payload.
        redis.store.set(LEADERBOARD_WINDOW_USAGE_WATERMARK_REDIS_KEY, 'fresh-watermark');
        redis.store.set(
          LEADERBOARD_WINDOW_USAGE_REDIS_KEY,
          JSON.stringify({
            expiresAt: Date.now() + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS,
            watermark: 'fresh-watermark',
            modelProviderRows: [
              {
                model: 'acme/fresh-model',
                provider: 'particle',
                sum_cost: 0,
                sum_tokens: 12_000_000,
                sum_input_tokens: 10_000_000,
                sum_cache_hit_tokens: 0,
                sum_request_count: 100,
                sum_error_count: 0,
                served_model: null,
              },
            ],
            modelUsageRows: [],
          })
        );
      }
      return result;
    };
    try {
      pending.resolve({
        rows: [
          {
            report: 'model_provider',
            model: 'acme/stale-model',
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
      await expect(load).resolves.toMatchObject({
        modelProviderRows: [{ model: 'acme/stale-model' }],
      });

      const stored = JSON.parse(redis.store.get(LEADERBOARD_WINDOW_USAGE_REDIS_KEY)!);
      expect(stored.watermark).toBe('fresh-watermark');
      expect(stored.modelProviderRows[0]?.model).toBe('acme/fresh-model');
      expect(redis.client.del).not.toHaveBeenCalledWith(LEADERBOARD_WINDOW_USAGE_REDIS_KEY);
    } finally {
      redis.client.set = originalSet;
    }
  });

  test('public report caches a shared entry only until its expiresAt', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const sharedRow = {
      usage_date: yesterday,
      model: 'acme/shared-model',
      mode: 'code',
      sum_tokens: 12_000_000,
      served_model: null,
    };
    redis.store.set(
      LEADERBOARD_WINDOW_USAGE_REDIS_KEY,
      JSON.stringify({
        expiresAt: 1_000_000 + 10_000,
        watermark: null,
        modelProviderRows: [],
        modelUsageRows: [sharedRow],
      })
    );
    await insertLeaderboardUsage([{ requested_model: 'acme/db-model' }]);

    await jest.isolateModulesAsync(async () => {
      const freshDrizzle = await import('@kilocode/web-shared/lib/drizzle');
      const freshReport = await import('@/lib/public-reports/leaderboard-model-usage');
      const freshExecuteSpy = jest.spyOn(freshDrizzle.readDb, 'execute');
      try {
        const first = await freshReport.leaderboardModelUsageReport.loader.loadCached();
        expect(first).toEqual([
          {
            usageDate: yesterday,
            model: 'shared-model',
            mode: 'code',
            tokens: 12_000_000,
          },
        ]);
        expect(usageScanSql(freshExecuteSpy)).toHaveLength(0);

        now.mockReturnValue(1_009_999);
        await expect(freshReport.leaderboardModelUsageReport.loader.loadCached()).resolves.toEqual(
          first
        );
        expect(usageScanSql(freshExecuteSpy)).toHaveLength(0);

        now.mockReturnValue(1_010_000);
        const refreshed = await freshReport.leaderboardModelUsageReport.loader.loadCached();
        expect(usageScanSql(freshExecuteSpy)).toHaveLength(1);
        expect(refreshed).toEqual([
          {
            usageDate: yesterday,
            model: 'db-model',
            mode: 'code',
            tokens: 12_000_000,
          },
        ]);
      } finally {
        freshExecuteSpy.mockRestore();
        await freshDrizzle.closeAllDrizzleConnections();
      }
    });
  });

  test('does not rebuild a last-known-good report on every request during failure backoff', async () => {
    await insertLeaderboardUsage([{ requested_model: 'acme/model' }]);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);

    await jest.isolateModulesAsync(async () => {
      const freshDrizzle = await import('@kilocode/web-shared/lib/drizzle');
      const freshReport = await import('@/lib/public-reports/leaderboard-model-usage');
      const freshExecuteSpy = jest.spyOn(freshDrizzle.readDb, 'execute');
      try {
        const first = await freshReport.leaderboardModelUsageReport.loader.loadCached();
        expect(first).not.toBeNull();
        expect(usageScanSql(freshExecuteSpy)).toHaveLength(1);

        now.mockReturnValue(1_000_000 + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS);
        freshExecuteSpy.mockImplementation((() =>
          Promise.reject(new Error('database down'))) as unknown as typeof readDb.execute);
        const fallback = await freshReport.leaderboardModelUsageReport.loader.loadCached();
        expect(fallback).toEqual(first);

        now.mockReturnValue(1_000_000 + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS + 1);
        await expect(freshReport.leaderboardModelUsageReport.loader.loadCached()).resolves.toBe(
          fallback
        );
      } finally {
        freshExecuteSpy.mockRestore();
        await freshDrizzle.closeAllDrizzleConnections();
      }
    });
  });

  test('shares cached window usage across cold instances through Redis', async () => {
    await insertLeaderboardUsage([{}]);
    const first = await loadLeaderboardWindowUsage();
    expect(first.modelProviderRows).toHaveLength(1);
    expect(redis.expirations.get(LEADERBOARD_WINDOW_USAGE_REDIS_KEY)).toBe(
      LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS / 1000
    );
    const raw = redis.store.get(LEADERBOARD_WINDOW_USAGE_REDIS_KEY);
    expect(raw).toBeDefined();
    const stored = JSON.parse(raw!) as { expiresAt: number };
    expect(stored.expiresAt).toBeGreaterThan(Date.now());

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

  test.each([
    ['malformed JSON', '{not json'],
    [
      'schema-invalid payload',
      JSON.stringify({
        expiresAt: Date.now() + LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS,
        modelProviderRows: [{ model: 1 }],
        modelUsageRows: [],
      }),
    ],
  ])('recovers from a %s payload stored in Redis', async (_label, payload) => {
    redis.store.set(LEADERBOARD_WINDOW_USAGE_REDIS_KEY, payload);
    await insertLeaderboardUsage([{}]);
    const executeSpy = jest.spyOn(readDb, 'execute');

    const usage = await loadLeaderboardWindowUsage();

    expect(usage.modelProviderRows).toHaveLength(1);
    expect(usageScanSql(executeSpy)).toHaveLength(1);
    expect(redis.client.del).toHaveBeenCalledWith(LEADERBOARD_WINDOW_USAGE_REDIS_KEY);
    expect(redis.store.has(LEADERBOARD_WINDOW_USAGE_REDIS_KEY)).toBe(true);

    await invalidateLeaderboardWindowUsageCache();
    redis.store.set(LEADERBOARD_WINDOW_USAGE_REDIS_KEY, payload);
    executeSpy.mockClear();
    await expect(loadLeaderboardWindowUsage()).resolves.toEqual(usage);
    expect(usageScanSql(executeSpy)).toHaveLength(1);
  });

  test('skips writing an oversized payload and clears a stale shared entry', async () => {
    redis.store.set(
      LEADERBOARD_WINDOW_USAGE_REDIS_KEY,
      JSON.stringify({ expiresAt: Date.now() - 1, modelProviderRows: [], modelUsageRows: [] })
    );
    const hugeModel = 'm'.repeat(LEADERBOARD_WINDOW_USAGE_CACHE_MAX_BYTES);
    const executeSpy = jest.spyOn(readDb, 'execute').mockImplementation((async () => ({
      rows: [
        {
          report: 'model_provider',
          model: hugeModel,
          provider: 'particle',
          usage_date: null,
          mode: null,
          sum_cost: 0,
          sum_tokens: 1,
          sum_input_tokens: 1,
          sum_cache_hit_tokens: 0,
          sum_request_count: 1,
          sum_error_count: 0,
          served_model: null,
        },
      ],
    })) as unknown as typeof readDb.execute);

    const usage = await loadLeaderboardWindowUsage();

    expect(usage.modelProviderRows).toHaveLength(1);
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(redis.client.set).not.toHaveBeenCalled();
    expect(redis.store.has(LEADERBOARD_WINDOW_USAGE_REDIS_KEY)).toBe(false);
  });

  test('fails open on Redis read errors and logs only the structured error name', async () => {
    await insertLeaderboardUsage([{}]);
    redis.failures.get = new Error('redis secret read message');

    const usage = await loadLeaderboardWindowUsage();

    expect(usage.modelProviderRows).toHaveLength(1);
    const messages = warningMessages().join('\n');
    expect(messages).toContain('leaderboard_window_usage_cache_unavailable');
    expect(messages).toContain('"action":"read"');
    expect(messages).toContain('"error":"Error"');
    expect(messages).not.toContain('redis secret read message');
  });

  test('fails open on Redis write errors and logs only the structured error name', async () => {
    await insertLeaderboardUsage([{}]);
    redis.failures.set = new Error('redis secret write message');

    const usage = await loadLeaderboardWindowUsage();

    expect(usage.modelProviderRows).toHaveLength(1);
    const messages = warningMessages().join('\n');
    expect(messages).toContain('leaderboard_window_usage_cache_unavailable');
    expect(messages).toContain('"action":"write"');
    expect(messages).toContain('"error":"Error"');
    expect(messages).not.toContain('redis secret write message');
  });

  test('fails open on Redis delete errors and logs only the structured error name', async () => {
    await insertLeaderboardUsage([{}]);
    await loadLeaderboardWindowUsage();
    redis.failures.del = new Error('redis secret delete message');

    await expect(invalidateLeaderboardWindowUsageCache()).resolves.toBeUndefined();

    const messages = warningMessages().join('\n');
    expect(messages).toContain('leaderboard_window_usage_cache_unavailable');
    expect(messages).toContain('"action":"delete"');
    expect(messages).toContain('"error":"Error"');
    expect(messages).not.toContain('redis secret delete message');
  });

  test('coalesces concurrent window usage loads into one scan', async () => {
    const pending = Promise.withResolvers<{ rows: unknown[] }>();
    const executeSpy = jest
      .spyOn(readDb, 'execute')
      .mockImplementation((() => pending.promise) as unknown as typeof readDb.execute);

    const first = loadLeaderboardWindowUsage();
    const second = loadLeaderboardWindowUsage();
    await new Promise(resolve => setImmediate(resolve));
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
});
