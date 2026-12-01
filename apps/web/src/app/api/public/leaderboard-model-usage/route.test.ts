import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import { resolveOpenRouterModelAlias } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { insertUsageHourly } from '@/tests/helpers/usage-hourly.helper';
import { insertLeaderboardUsage, utcDaysAgo } from '@/tests/helpers/leaderboard-usage.helper';
import { GET } from './route';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = {
    get: jest.fn(),
    set: jest.fn(),
  };
  return { redisClient, getRedisClient: async () => redisClient };
});
const { redisClient } = jest.requireMock<{ redisClient: RedisClient }>(
  '@kilocode/web-shared/lib/redis'
);

// Without the in-process cache, every GET reads the rows the test inserted.
jest.mock('@kilocode/web-shared/lib/cached-fetch', () => ({
  createCachedFetch:
    <T>(fetcher: () => Promise<T>, _ttlMs: number, fallback: T) =>
    async () => {
      try {
        return await fetcher();
      } catch {
        return fallback;
      }
    },
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  resolveOpenRouterModelAlias: jest.fn(),
}));

const yesterday = utcDaysAgo(1);

describe('GET /api/public/leaderboard-model-usage', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    jest.mocked(redisClient.get).mockReset().mockResolvedValue(null);
    jest.mocked(redisClient.set).mockReset().mockResolvedValue('OK');
    jest
      .mocked(resolveOpenRouterModelAlias)
      .mockReset()
      .mockImplementation(async model => model);
  });

  test('answers 502 while the rollup has no rows in the window', async () => {
    await insertLeaderboardUsage([{ usage_date: utcDaysAgo(0) }, { usage_date: utcDaysAgo(8) }]);

    const response = await GET();

    expect(response.status).toBe(502);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  test('reads the seven complete UTC days before today', async () => {
    await insertLeaderboardUsage([
      { usage_date: utcDaysAgo(0), input_tokens: 1, output_tokens: 0 },
      { usage_date: utcDaysAgo(1), input_tokens: 10, output_tokens: 5 },
      { usage_date: utcDaysAgo(7), input_tokens: 20, output_tokens: 0 },
      { usage_date: utcDaysAgo(8), input_tokens: 40, output_tokens: 0 },
    ]);

    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('public');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await response.json()).toEqual([
      { usageDate: utcDaysAgo(1), model: 'model', mode: 'code', tokens: 15 },
      { usageDate: utcDaysAgo(7), model: 'model', mode: 'code', tokens: 20 },
    ]);
    expect(redisClient.get).toHaveBeenCalledWith('public-api:leaderboard-model-usage:v1');
    expect(redisClient.set).toHaveBeenCalledWith('public-api:leaderboard-model-usage:v1', expect.any(String), {
      ex: 3600,
    });
  });

  test('sums the hours of each UTC day', async () => {
    await insertLeaderboardUsage([
      { hour_start: `${utcDaysAgo(2)}T00:00:00.000Z`, input_tokens: 1, output_tokens: 2 },
      { hour_start: `${utcDaysAgo(2)}T23:00:00.000Z`, input_tokens: 4, output_tokens: 8 },
      { hour_start: `${utcDaysAgo(1)}T00:00:00.000Z`, input_tokens: 16, output_tokens: 0 },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: utcDaysAgo(1), model: 'model', mode: 'code', tokens: 16 },
      { usageDate: utcDaysAgo(2), model: 'model', mode: 'code', tokens: 15 },
    ]);
  });

  test('sums usage that differs only in dimensions the leaderboard ignores', async () => {
    const hour = `${utcDaysAgo(1)}T12:00:00.000Z`;
    const model = { requestedModel: 'acme/model', model: 'acme/model', provider: 'openrouter' };
    await insertUsageHourly({ hour, ...model, userNumericId: 1, feature: 'a', inputTokens: 3 });
    await insertUsageHourly({ hour, ...model, userNumericId: 2, feature: 'b', inputTokens: 4 });
    await insertUsageHourly({ hour, ...model, organizationNumericId: 9, inputTokens: 5 });
    await insertLeaderboardUsage([{ hour_start: hour, model: 'acme/other', requested_model: 'acme/other', input_tokens: 100, output_tokens: 0 }]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: utcDaysAgo(1), model: 'other', mode: 'code', tokens: 100 },
      { usageDate: utcDaysAgo(1), model: 'model', mode: null, tokens: 12 },
    ]);
  });

  test('applies the input filter per day, so an hour without input still counts', async () => {
    await insertLeaderboardUsage([
      { hour_start: `${utcDaysAgo(1)}T08:00:00.000Z`, input_tokens: 10, output_tokens: 0 },
      { hour_start: `${utcDaysAgo(1)}T09:00:00.000Z`, input_tokens: 0, output_tokens: 5 },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: utcDaysAgo(1), model: 'model', mode: 'code', tokens: 15 },
    ]);
  });

  test('reads only the hours of the seven complete UTC days before today', async () => {
    await insertLeaderboardUsage([
      { hour_start: `${utcDaysAgo(8)}T23:00:00.000Z`, input_tokens: 1, output_tokens: 0 },
      { hour_start: `${utcDaysAgo(7)}T00:00:00.000Z`, input_tokens: 2, output_tokens: 0 },
      { hour_start: `${utcDaysAgo(1)}T23:00:00.000Z`, input_tokens: 4, output_tokens: 0 },
      { hour_start: `${utcDaysAgo(0)}T00:00:00.000Z`, input_tokens: 8, output_tokens: 0 },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: utcDaysAgo(1), model: 'model', mode: 'code', tokens: 4 },
      { usageDate: utcDaysAgo(7), model: 'model', mode: 'code', tokens: 2 },
    ]);
  });

  test('leaves out a day with an hour that was not built', async () => {
    await insertLeaderboardUsage([{ usage_date: utcDaysAgo(1), input_tokens: 10 }], {
      recordedHours: 23,
    });
    await insertLeaderboardUsage([{ usage_date: utcDaysAgo(2), input_tokens: 20 }]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: utcDaysAgo(2), model: 'model', mode: 'code', tokens: 2_000_020 },
    ]);
  });

  test('answers 502 while no day in the window is complete', async () => {
    await insertLeaderboardUsage([{ usage_date: utcDaysAgo(1) }], { recordedHours: 23 });

    const response = await GET();

    expect(response.status).toBe(502);
  });

  test('classifies modes without treating the KiloClaw feature as a mode', async () => {
    await insertLeaderboardUsage([
      { mode: 'Code', input_tokens: 700, output_tokens: 0 },
      { mode: 'review', input_tokens: 600, output_tokens: 0 },
      { mode: 'plan', input_tokens: 500, output_tokens: 0 },
      { mode: 'ask', input_tokens: 400, output_tokens: 0 },
      { mode: 'debug', input_tokens: 300, output_tokens: 0 },
      { mode: 'kiloclaw', input_tokens: 100, output_tokens: 0 },
      { mode: null, input_tokens: 100, output_tokens: 0 },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: yesterday, model: 'model', mode: 'code', tokens: 700 },
      { usageDate: yesterday, model: 'model', mode: 'review', tokens: 600 },
      { usageDate: yesterday, model: 'model', mode: 'plan', tokens: 500 },
      { usageDate: yesterday, model: 'model', mode: 'ask', tokens: 400 },
      { usageDate: yesterday, model: 'model', mode: 'debug', tokens: 300 },
      { usageDate: yesterday, model: 'model', mode: null, tokens: 200 },
    ]);
  });

  test('merges rows whose models normalize to the same leaderboard name', async () => {
    await insertLeaderboardUsage([
      { requested_model: 'acme/model', input_tokens: 1_000_000, output_tokens: 0 },
      { requested_model: 'other/acme/model:nitro', input_tokens: 2_000_000, output_tokens: 0 },
      { requested_model: 'acme/model:free', input_tokens: 4_000_000, output_tokens: 0 },
      {
        requested_model: 'openrouter/free',
        model: null,
        input_tokens: 500_000,
        output_tokens: 0,
      },
      { requested_model: 'acme/model', mode: 'plan', input_tokens: 3_500_000, output_tokens: 0 },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: yesterday, model: 'model:free', mode: 'code', tokens: 4_000_000 },
      { usageDate: yesterday, model: 'model', mode: 'plan', tokens: 3_500_000 },
      { usageDate: yesterday, model: 'model', mode: 'code', tokens: 3_000_000 },
      { usageDate: yesterday, model: 'openrouter/free', mode: 'code', tokens: 500_000 },
    ]);
  });

  test('attributes OpenRouter router ids to the served model', async () => {
    await insertLeaderboardUsage([
      {
        requested_model: 'openrouter/auto',
        model: 'anthropic/claude-sonnet-4.5',
        input_tokens: 1_500_000,
        output_tokens: 0,
      },
      { requested_model: null, model: 'upstream/model', input_tokens: 1_000_000, output_tokens: 0 },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: yesterday, model: 'claude-sonnet-4.5', mode: 'code', tokens: 1_500_000 },
      { usageDate: yesterday, model: 'model', mode: 'code', tokens: 1_000_000 },
    ]);
  });

  test('resolves latest aliases to their current gateway target, falling back to the served model', async () => {
    jest
      .mocked(resolveOpenRouterModelAlias)
      .mockImplementation(async model =>
        model === '~deepseek/deepseek-pro-latest' ? 'deepseek/deepseek-v4-pro-0813' : model
      );
    await insertLeaderboardUsage([
      {
        requested_model: '~deepseek/deepseek-pro-latest',
        model: 'deepseek-v4-pro',
        input_tokens: 6_000_000,
        output_tokens: 0,
      },
      {
        requested_model: 'deepseek/deepseek-v4-pro-0813',
        model: 'deepseek-v4-pro',
        input_tokens: 6_000_000,
        output_tokens: 0,
      },
      {
        requested_model: '~deepseek/unresolved-latest',
        model: 'vendor/served-model',
        input_tokens: 2_000_000,
        output_tokens: 0,
      },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: yesterday, model: 'deepseek-v4-pro-0813', mode: 'code', tokens: 12_000_000 },
      { usageDate: yesterday, model: 'served-model', mode: 'code', tokens: 2_000_000 },
    ]);
  });

  test('excludes private models and usage without input tokens', async () => {
    await insertLeaderboardUsage([
      { provider: 'custom', requested_model: 'reflection/beam-free', input_tokens: 600 },
      { provider: 'custom', requested_model: 'stealth/glyph-cluster', input_tokens: 500 },
      {
        provider: 'custom',
        requested_model: null,
        model: 'reflection/beam-free',
        input_tokens: 400,
      },
      { provider: 'custom', requested_model: 'private/model', input_tokens: 10_000 },
      { provider: 'custom-public', requested_model: 'acme/public-model', input_tokens: 300 },
      {
        provider: 'direct-byok',
        requested_model: 'private-a1b2c3d4e5/acme/private-coder',
        model: 'acme-internal-coder',
        is_user_byok: true,
        input_tokens: 10_000,
      },
      {
        provider: 'direct-byok',
        requested_model: 'acme/catalog-coder',
        model: 'acme-internal-coder',
        inference_provider: 'private-a1b2c3d4e5',
        is_user_byok: true,
        input_tokens: 200,
      },
      { requested_model: 'acme/no-input', input_tokens: 0 },
    ]);

    const response = await GET();

    expect(
      ((await response.json()) as { model: string }[]).map(usage => usage.model).sort()
    ).toEqual(['catalog-coder', 'public-model']);
  });
});
