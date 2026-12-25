import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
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
    __providerUsageRouteRedisMock?: Map<string, string>;
  };
  const store = (globalState.__providerUsageRouteRedisMock ??= new Map<string, string>());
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
    globalThis as typeof globalThis & { __providerUsageRouteRedisMock?: Map<string, string> }
  ).__providerUsageRouteRedisMock;
  if (!store) throw new Error('Redis test double was not initialized');
  return store;
}

describe('GET /api/public/leaderboard-model-provider-usage', () => {
  beforeEach(async () => {
    getMockRouteRedis().clear();
    await cleanupDbForTest();
  });

  test('answers 502 while the rollup has no rows in the window', async () => {
    await insertLeaderboardUsage([{ usage_date: utcDaysAgo(0) }]);

    const response = await GET();

    expect(response.status).toBe(502);
  });

  test('sums the window per model and inference provider before calculating ratios', async () => {
    await insertLeaderboardUsage([
      {
        usage_date: utcDaysAgo(1),
        requested_model: 'synthetic/alias-test-model',
        inference_provider: 'Particle AI',
        cost_microdollars: 6_000_000,
        input_tokens: 4_000_000,
        output_tokens: 2_000_000,
        cache_hit_tokens: 1_000_000,
        request_count: 30,
      },
      {
        usage_date: utcDaysAgo(30),
        requested_model: 'synthetic/alias-test-model',
        inference_provider: 'particle',
        cost_microdollars: 18_000_000,
        input_tokens: 4_000_000,
        output_tokens: 2_000_000,
        cache_hit_tokens: 1_000_000,
        request_count: 70,
      },
      {
        usage_date: utcDaysAgo(31),
        requested_model: 'synthetic/alias-test-model',
        inference_provider: 'particle',
        input_tokens: 100_000_000,
      },
    ]);

    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await response.json()).toEqual([
      {
        model: 'alias-test-model',
        provider: 'Particle AI',
        sumTokens: 12_000_000,
        costPerRequest: 0.24,
        costPerMillionTokens: 2,
        cacheRatio: 0.25,
        errorRate: 0,
        percentageOfModel: 100,
      },
    ]);
  });

  test('keeps providers at 0.05% of a low-volume model and omits smaller shares', async () => {
    // With 2 million tokens across all providers, the cutoff is exactly 1,000 tokens.
    await insertLeaderboardUsage([
      { inference_provider: 'bedrock', input_tokens: 1_998_000, output_tokens: 1 },
      { inference_provider: 'google', input_tokens: 999, output_tokens: 1 },
      { inference_provider: 'particle', input_tokens: 998, output_tokens: 1 },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      expect.objectContaining({ provider: 'Amazon Bedrock' }),
      expect.objectContaining({ provider: 'Google', percentageOfModel: 0.05 }),
    ]);
  });

  test('leaves out a day that the daily rollup has not built', async () => {
    await insertLeaderboardUsage(
      [{ usage_date: utcDaysAgo(1), requested_model: 'acme/unbuilt-day' }],
      { recorded: false }
    );
    await insertLeaderboardUsage([
      { usage_date: utcDaysAgo(2), user_numeric_id: 1, requested_model: 'acme/built-day' },
      { usage_date: utcDaysAgo(2), user_numeric_id: 2, requested_model: 'acme/built-day' },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      expect.objectContaining({ model: 'built-day', sumTokens: 24_000_000 }),
    ]);
  });

  test('applies the output filter per day, so a row of only errors still counts', async () => {
    await insertLeaderboardUsage([
      { user_numeric_id: 1, request_count: 90 },
      {
        user_numeric_id: 2,
        input_tokens: 0,
        output_tokens: 0,
        request_count: 10,
        error_count: 10,
      },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      expect.objectContaining({ model: 'model', sumTokens: 12_000_000, errorRate: 0.1 }),
    ]);
  });

  test('reads only the 30 complete UTC days before today', async () => {
    await insertLeaderboardUsage([
      { usage_date: utcDaysAgo(31), requested_model: 'acme/too-old' },
      { usage_date: utcDaysAgo(30), requested_model: 'acme/first-day' },
      { usage_date: utcDaysAgo(1), requested_model: 'acme/last-day' },
      { usage_date: utcDaysAgo(0), requested_model: 'acme/today' },
    ]);

    const response = await GET();

    expect(
      ((await response.json()) as { model: string }[]).map(usage => usage.model).sort()
    ).toEqual(['first-day', 'last-day']);
  });

  test('keeps Claude Platform on AWS separate from Amazon Bedrock for the same model', async () => {
    await insertLeaderboardUsage([
      { requested_model: 'synthetic/model', inference_provider: 'claudeaws' },
      { requested_model: 'synthetic/model', inference_provider: 'bedrock' },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      expect.objectContaining({
        model: 'model',
        provider: 'Amazon Bedrock',
        sumTokens: 12_000_000,
        percentageOfModel: 50,
      }),
      expect.objectContaining({
        model: 'model',
        provider: 'Claude Platform on AWS',
        sumTokens: 12_000_000,
        percentageOfModel: 50,
      }),
    ]);
  });

  test('beautifies the Meituan inference provider', async () => {
    await insertLeaderboardUsage([
      { requested_model: 'meituan/longcat-flash-chat', inference_provider: 'meituan' },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      expect.objectContaining({ model: 'longcat-flash-chat', provider: 'Meituan LongCat' }),
    ]);
  });

  test('uses the served router model across gateways but hides direct BYOK names', async () => {
    await insertLeaderboardUsage([
      {
        provider: 'vercel',
        requested_model: 'openrouter/auto',
        model: 'anthropic/claude-sonnet-4.5',
        input_tokens: 2_000_000,
        output_tokens: 1_000_000,
      },
      {
        provider: 'direct-byok',
        requested_model: 'openrouter/auto',
        model: 'acme-internal-coder',
        input_tokens: 4_000_000,
        output_tokens: 1_000_000,
      },
      {
        provider: 'openrouter',
        requested_model: 'openrouter/auto',
        model: '',
        input_tokens: 3_000_000,
        output_tokens: 1_000_000,
      },
    ]);

    const response = await GET();

    expect(
      ((await response.json()) as { model: string }[]).map(usage => usage.model)
    ).toEqual(['openrouter/auto', 'claude-sonnet-4.5']);
  });

  test('merges a free snapshot across OpenRouter, latest alias and direct requests', async () => {
    const model = 'recursive/flint-v1.1-20261202:free';
    await insertLeaderboardUsage([
      { requested_model: 'openrouter/free', model },
      { requested_model: '~recursive/flint-latest:free', model },
      { requested_model: 'recursive/flint-v1.1:free', model },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      expect.objectContaining({ model: 'flint-v1.1:free', sumTokens: 36_000_000 }),
    ]);
  });

  test('skips rows whose resolved model normalizes to an empty string', async () => {
    await insertLeaderboardUsage([
      { requested_model: ':nitro', input_tokens: 4_000_000, output_tokens: 1_000_000 },
      { requested_model: 'acme/valid', input_tokens: 2_000_000, output_tokens: 1_000_000 },
    ]);

    const response = await GET();

    expect(response.status).toBe(200);
    expect(
      ((await response.json()) as { model: string }[]).map(usage => usage.model)
    ).toEqual(['valid']);
  });

  test('answers 502 when every row resolves to an empty model', async () => {
    await insertLeaderboardUsage([{ requested_model: ':nitro', input_tokens: 4_000_000 }]);

    const response = await GET();

    expect(response.status).toBe(502);
  });

  test('keeps inference providers on the release they served across an alias change', async () => {
    const alias = '~deepseek/deepseek-flash-latest';
    const current = 'deepseek/deepseek-v4.1-flash-1214';
    await insertLeaderboardUsage([
      {
        usage_date: utcDaysAgo(25),
        provider: 'partner',
        requested_model: alias,
        model: 'deepseek-v4-1-flash-1017',
        inference_provider: 'mistral',
      },
      {
        usage_date: utcDaysAgo(10),
        provider: 'vercel',
        requested_model: `${alias}:tee`,
        model: 'deepseek/deepseek-v4.1-flash-1017',
        inference_provider: 'mistral',
      },
      { provider: 'vercel', requested_model: alias, model: current, inference_provider: 'baseten' },
    ]);

    const response = await GET();

    expect(await response.json()).toEqual([
      expect.objectContaining({
        model: 'deepseek-v4.1-flash-1017',
        provider: 'Mistral',
        sumTokens: 24_000_000,
        percentageOfModel: 100,
      }),
      expect.objectContaining({
        model: 'deepseek-v4.1-flash-1214',
        provider: 'Baseten',
        sumTokens: 12_000_000,
        percentageOfModel: 100,
      }),
    ]);
  });

  test('excludes BYOK, private models, mercury-edit and rows without output', async () => {
    await insertLeaderboardUsage([
      { requested_model: 'acme/kept' },
      { requested_model: 'acme/user-byok', is_user_byok: true },
      { provider: 'custom', requested_model: 'private/model' },
      { provider: 'custom', requested_model: 'reflection/beam-free' },
      { provider: 'custom', requested_model: null, model: 'reflection/beam-free' },
      { provider: 'direct-byok', requested_model: 'private-a1b2c3d4e5/acme/private-coder' },
      { requested_model: 'inception/mercury-edit' },
      { requested_model: 'acme/no-output', output_tokens: 0 },
    ]);

    const response = await GET();

    expect(
      ((await response.json()) as { model: string }[]).map(usage => usage.model).sort()
    ).toEqual(['kept']);
  });
});
