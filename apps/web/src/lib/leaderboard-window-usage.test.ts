import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { cleanupDbForTest, readDb } from '@kilocode/web-shared/lib/drizzle';
import { insertLeaderboardUsage, utcDaysAgo } from '@/tests/helpers/leaderboard-usage.helper';
import {
  invalidateLeaderboardWindowUsageCache,
  LEADERBOARD_MODEL_USAGE_MODES,
  LEADERBOARD_WINDOW_USAGE_CACHE_TTL_MS,
  loadLeaderboardWindowUsage,
} from '@/lib/leaderboard-window-usage';
import { leaderboardModelProviderUsageReport } from '@/lib/public-reports/leaderboard-model-provider-usage';
import {
  leaderboardModelUsageReport,
  modelUsageSchema,
} from '@/lib/public-reports/leaderboard-model-usage';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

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
    .filter(sqlText => sqlText.includes('from leaderboard_usage_daily'));
}

const yesterday = utcDaysAgo(1);

describe('leaderboard window usage', () => {
  beforeEach(async () => {
    invalidateLeaderboardWindowUsageCache();
    await cleanupDbForTest();
  });

  afterEach(() => {
    invalidateLeaderboardWindowUsageCache();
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

    invalidateLeaderboardWindowUsageCache();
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

  test('loads both leaderboard reports from one shared leaderboard_usage_daily scan', async () => {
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
