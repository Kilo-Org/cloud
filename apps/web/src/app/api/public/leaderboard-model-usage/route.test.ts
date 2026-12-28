import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { insertUsageDaily } from '@/tests/helpers/usage-daily.helper';
import { insertLeaderboardUsage, utcDaysAgo } from '@/tests/helpers/leaderboard-usage.helper';
import { GET } from './route';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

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

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const globalState = globalThis as typeof globalThis & {
    __modelUsageRouteRedisMock?: Map<string, string>;
  };
  const store = (globalState.__modelUsageRouteRedisMock ??= new Map<string, string>());
  return {
    getRedisClient: async () => ({
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: string) => {
        store.set(key, value);
        return 'OK';
      },
      del: async (key: string) => {
        store.delete(key);
        return 1;
      },
    }),
  };
});

function getMockRouteRedis(): Map<string, string> {
  const store = (
    globalThis as typeof globalThis & { __modelUsageRouteRedisMock?: Map<string, string> }
  ).__modelUsageRouteRedisMock;
  if (!store) throw new Error('Redis test double was not initialized');
  return store;
}

const yesterday = utcDaysAgo(1);

describe('GET /api/public/leaderboard-model-usage', () => {
  beforeEach(async () => {
    getMockRouteRedis().clear();
    await cleanupDbForTest();
  });

  test('answers 502 while the rollup has no rows in the window', async () => {
    await insertLeaderboardUsage([{ usage_date: utcDaysAgo(0) }, { usage_date: utcDaysAgo(31) }]);

    const response = await GET();

    expect(response.status).toBe(502);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  test('reads the 30 complete UTC days before today', async () => {
    await insertLeaderboardUsage([
      { usage_date: utcDaysAgo(0), input_tokens: 1, output_tokens: 0 },
      { usage_date: utcDaysAgo(1), input_tokens: 10, output_tokens: 5 },
      { usage_date: utcDaysAgo(30), input_tokens: 20, output_tokens: 0 },
      { usage_date: utcDaysAgo(31), input_tokens: 40, output_tokens: 0 },
    ]);

    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('public');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await response.json()).toEqual([
      { usageDate: utcDaysAgo(1), model: 'model', mode: 'code', tokens: 15 },
      { usageDate: utcDaysAgo(30), model: 'model', mode: 'code', tokens: 20 },
    ]);
  });

  test('sums the rows of each UTC day', async () => {
    await insertLeaderboardUsage([
      { usage_date: utcDaysAgo(2), user_numeric_id: 1, input_tokens: 1, output_tokens: 2 },
      { usage_date: utcDaysAgo(2), user_numeric_id: 2, input_tokens: 4, output_tokens: 8 },
      { usage_date: utcDaysAgo(1), user_numeric_id: 1, input_tokens: 16, output_tokens: 0 },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: utcDaysAgo(1), model: 'model', mode: 'code', tokens: 16 },
      { usageDate: utcDaysAgo(2), model: 'model', mode: 'code', tokens: 15 },
    ]);
  });

  test('sums usage that differs only in dimensions the leaderboard ignores', async () => {
    const day = utcDaysAgo(1);
    const model = { requestedModel: 'acme/model', model: 'acme/model', provider: 'openrouter' };
    await insertUsageDaily({ day, ...model, userNumericId: 1, feature: 'a', inputTokens: 3 });
    await insertUsageDaily({ day, ...model, userNumericId: 2, feature: 'b', inputTokens: 4 });
    await insertUsageDaily({ day, ...model, organizationNumericId: 9, inputTokens: 5 });
    await insertLeaderboardUsage([
      {
        usage_date: day,
        model: 'acme/other',
        requested_model: 'acme/other',
        input_tokens: 100,
        output_tokens: 0,
      },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: utcDaysAgo(1), model: 'other', mode: 'code', tokens: 100 },
      { usageDate: utcDaysAgo(1), model: 'model', mode: null, tokens: 12 },
    ]);
  });

  test('applies the input filter per day, so a row without input still counts', async () => {
    await insertLeaderboardUsage([
      { user_numeric_id: 1, input_tokens: 10, output_tokens: 0 },
      { user_numeric_id: 2, input_tokens: 0, output_tokens: 5 },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: utcDaysAgo(1), model: 'model', mode: 'code', tokens: 15 },
    ]);
  });

  test('leaves out a day that the daily rollup has not built', async () => {
    await insertLeaderboardUsage([{ usage_date: utcDaysAgo(1), input_tokens: 10 }], {
      recorded: false,
    });
    await insertLeaderboardUsage([{ usage_date: utcDaysAgo(2), input_tokens: 20 }]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: utcDaysAgo(2), model: 'model', mode: 'code', tokens: 2_000_020 },
    ]);
  });

  test('answers 502 while no day in the window is built', async () => {
    await insertLeaderboardUsage([{ usage_date: utcDaysAgo(1) }], { recorded: false });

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

  test('merges legacy mode aliases with their canonical modes without matching custom names', async () => {
    await insertLeaderboardUsage([
      { mode: 'code', input_tokens: 70, output_tokens: 0 },
      { mode: 'Build', input_tokens: 30, output_tokens: 0 },
      { mode: 'plan', input_tokens: 50, output_tokens: 0 },
      { mode: 'Architect', input_tokens: 20, output_tokens: 0 },
      { mode: 'custom-build', input_tokens: 10, output_tokens: 0 },
      { mode: 'custom-architect', input_tokens: 5, output_tokens: 0 },
      { mode: 'orchestrator', input_tokens: 1, output_tokens: 0 },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: yesterday, model: 'model', mode: 'code', tokens: 100 },
      { usageDate: yesterday, model: 'model', mode: 'plan', tokens: 70 },
      { usageDate: yesterday, model: 'model', mode: null, tokens: 16 },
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

  test('keeps the router ID for direct BYOK or a missing served name', async () => {
    await insertLeaderboardUsage([
      {
        provider: 'openrouter',
        requested_model: 'openrouter/auto',
        model: 'anthropic/claude-sonnet-4.5',
        input_tokens: 1_000_000,
        output_tokens: 0,
      },
      {
        provider: 'direct-byok',
        requested_model: 'openrouter/auto',
        model: 'acme-internal-coder',
        input_tokens: 2_000_000,
        output_tokens: 0,
      },
      {
        provider: 'openrouter',
        requested_model: 'openrouter/auto',
        model: '   ',
        input_tokens: 3_000_000,
        output_tokens: 0,
      },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: yesterday, model: 'openrouter/auto', mode: 'code', tokens: 5_000_000 },
      { usageDate: yesterday, model: 'claude-sonnet-4.5', mode: 'code', tokens: 1_000_000 },
    ]);
  });

  test('skips rows whose resolved model normalizes to an empty string', async () => {
    await insertLeaderboardUsage([
      { requested_model: ':nitro', input_tokens: 5_000_000, output_tokens: 0 },
      {
        provider: 'direct-byok',
        requested_model: 'openrouter/auto',
        model: ':nitro',
        input_tokens: 3_000_000,
        output_tokens: 0,
      },
      { requested_model: 'acme/valid', input_tokens: 2_000_000, output_tokens: 0 },
    ]);

    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      { usageDate: yesterday, model: 'openrouter/auto', mode: 'code', tokens: 3_000_000 },
      { usageDate: yesterday, model: 'valid', mode: 'code', tokens: 2_000_000 },
    ]);
  });

  test('answers 502 when every row resolves to an empty model', async () => {
    await insertLeaderboardUsage([{ requested_model: ':nitro', input_tokens: 5_000_000 }]);

    const response = await GET();

    expect(response.status).toBe(502);
  });

  test('normalizes served OpenRouter snapshots and falls back to the router for unusable IDs', async () => {
    await insertLeaderboardUsage([
      {
        requested_model: 'openrouter/auto',
        model: 'openai/gpt-6.2-sol-20261117',
        input_tokens: 1_500_000,
        output_tokens: 0,
      },
      { requested_model: 'openrouter/auto', model: ':nitro', input_tokens: 500_000, output_tokens: 0 },
      { requested_model: null, model: 'upstream/model', input_tokens: 1_000_000, output_tokens: 0 },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: yesterday, model: 'gpt-6.2-sol', mode: 'code', tokens: 1_500_000 },
      { usageDate: yesterday, model: 'model', mode: 'code', tokens: 1_000_000 },
      { usageDate: yesterday, model: 'openrouter/auto', mode: 'code', tokens: 500_000 },
    ]);
  });

  test('attributes named routers across gateways while hiding direct BYOK names', async () => {
    const model = 'deepseek/deepseek-v4.1-flash-1017';
    await insertLeaderboardUsage([
      { requested_model: 'typesafe/jev-router', provider: 'partner', model },
      { requested_model: 'nvidia/switchyard', model },
      { requested_model: 'typesafe/jev-router', provider: 'direct-byok', model: 'internal-only' },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: yesterday, model: 'deepseek-v4.1-flash-1017', mode: 'code', tokens: 24_000_000 },
      { usageDate: yesterday, model: 'jev-router', mode: 'code', tokens: 12_000_000 },
    ]);
  });

  test('merges dated snapshots with direct requests and keeps private routes under the alias', async () => {
    await insertLeaderboardUsage([
      {
        requested_model: '~typesafe/jev-latest',
        model: 'typesafe/jev-1.14-20261014',
        input_tokens: 6_000_000,
        output_tokens: 0,
      },
      {
        requested_model: 'typesafe/jev-1.14',
        model: 'typesafe/jev-1.14-20261014',
        input_tokens: 6_000_000,
        output_tokens: 0,
      },
      {
        requested_model: '~typesafe/jev-latest',
        provider: 'direct-byok',
        inference_provider: 'private-a1b2c3d4e5',
        is_user_byok: true,
        model: 'internal-checkpoint',
        input_tokens: 3_000_000,
        output_tokens: 0,
      },
      {
        requested_model: '~deepseek/unresolved-latest',
        model: 'vendor/served-model',
        input_tokens: 2_000_000,
        output_tokens: 0,
      },
      {
        requested_model: '~deepseek/blank-served-latest',
        model: ':nitro',
        input_tokens: 1_000_000,
        output_tokens: 0,
      },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      { usageDate: yesterday, model: 'jev-1.14', mode: 'code', tokens: 12_000_000 },
      { usageDate: yesterday, model: 'jev-latest', mode: 'code', tokens: 3_000_000 },
      { usageDate: yesterday, model: 'served-model', mode: 'code', tokens: 2_000_000 },
      { usageDate: yesterday, model: 'blank-served-latest', mode: 'code', tokens: 1_000_000 },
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
