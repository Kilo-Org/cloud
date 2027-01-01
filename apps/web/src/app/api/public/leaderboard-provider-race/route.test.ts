import { describe, test, expect, beforeEach } from '@jest/globals';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import {
  buildLeaderboardUsage,
  insertUsageDaily,
  recordUsageDays,
} from '@/tests/helpers/usage-daily.helper';
import { GET, OPTIONS } from './route';
import {
  PROVIDER_RACE_START,
  providerRaceSchema,
} from '@/lib/public-reports/provider-race-schema';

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

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const firstWeekStartMs = Date.parse(`${PROVIDER_RACE_START}T00:00:00.000Z`);
const currentWeekStartMs = (() => {
  const now = new Date();
  return (
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) -
    ((now.getUTCDay() + 6) % 7) * DAY_MS
  );
})();
const firstWeekStart = PROVIDER_RACE_START;
const firstWeekEnd = new Date(firstWeekStartMs + WEEK_MS).toISOString().slice(0, 10);
const firstWeekLastDay = new Date(firstWeekStartMs + WEEK_MS - DAY_MS).toISOString().slice(0, 10);

async function insertUsage(
  day: string,
  model: string | null,
  requestedModel: string | null,
  tokens: number
) {
  await insertUsageDaily({ day, model, requestedModel, inputTokens: tokens, outputTokens: 1 });
}

async function readRows() {
  await buildLeaderboardUsage();
  const response = await GET();
  expect(response.status).toBe(200);
  return providerRaceSchema.parse(await response.json());
}

describe('GET /api/public/leaderboard-provider-race', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  test('serves public cache and CORS headers', async () => {
    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('public');
    expect(response.headers.get('Cache-Control')).toContain('s-maxage=');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  test('sums complete weeks by lab', async () => {
    await recordUsageDays(firstWeekStart, firstWeekEnd);
    await insertUsage(firstWeekStart, 'nvidia/nemotron-3-ultra-550b-a55b:free', null, 99);
    await insertUsage(firstWeekLastDay, 'nvidia/nemotron-3.5-super-vl:free', 'openrouter/free', 49);
    await insertUsage(firstWeekStart, 'anthropic/claude-opus-5.5', null, 9);
    await insertUsage(firstWeekStart, null, 'deepseek/deepseek-v4.1-flash', 19);
    await insertUsage(firstWeekStart, 'acme/mystery', null, 4);
    await insertUsage(firstWeekStart, 's3://bucket/checkpoint', null, 1_000);

    expect(await readRows()).toEqual([
      { weekStart: PROVIDER_RACE_START, provider: 'NVIDIA', isOpenWeights: true, tokens: 150 },
      {
        weekStart: PROVIDER_RACE_START,
        provider: 'DeepSeek',
        isOpenWeights: true,
        tokens: 20,
      },
      {
        weekStart: PROVIDER_RACE_START,
        provider: 'Anthropic',
        isOpenWeights: false,
        tokens: 10,
      },
      { weekStart: PROVIDER_RACE_START, provider: 'other', isOpenWeights: false, tokens: 5 },
    ]);
  });

  test('splits a lab by open weights', async () => {
    await recordUsageDays(firstWeekStart, firstWeekEnd);
    await insertUsage(firstWeekStart, 'zai/glm-5.3-flash', null, 29);
    await insertUsage(firstWeekStart, 'zai/glm-5.3-flashx', null, 39);

    expect(await readRows()).toEqual([
      { weekStart: PROVIDER_RACE_START, provider: 'Z.ai', isOpenWeights: false, tokens: 40 },
      { weekStart: PROVIDER_RACE_START, provider: 'Z.ai', isOpenWeights: true, tokens: 30 },
    ]);
  });

  test('leaves out a week with a day missing from the rollup', async () => {
    await recordUsageDays(firstWeekStart, firstWeekLastDay);
    await insertUsage(firstWeekStart, 'anthropic/claude-opus-5.5', null, 9);

    expect(await readRows()).toEqual([]);
  });

  test('leaves out usage before the first week', async () => {
    const before = new Date(firstWeekStartMs - WEEK_MS).toISOString().slice(0, 10);
    await recordUsageDays(before, firstWeekEnd);
    await insertUsage(before, 'anthropic/claude-opus-5.5', null, 9);

    expect(await readRows()).toEqual([]);
  });

  test('leaves out the current week', async () => {
    const currentWeekStart = new Date(currentWeekStartMs).toISOString().slice(0, 10);
    await recordUsageDays(
      currentWeekStart,
      new Date(currentWeekStartMs + WEEK_MS).toISOString().slice(0, 10)
    );
    await insertUsage(currentWeekStart, 'anthropic/claude-opus-5.5', null, 9);

    expect(await readRows()).toEqual([]);
  });
});

describe('OPTIONS /api/public/leaderboard-provider-race', () => {
  test('returns 204 with CORS headers', () => {
    const response = OPTIONS();

    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(response.headers.get('Access-Control-Allow-Methods')).toBe('GET');
  });
});
