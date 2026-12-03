import { describe, test, expect, beforeEach } from '@jest/globals';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { insertUsageDaily, recordUsageDays } from '@/tests/helpers/usage-daily.helper';
import { GET, OPTIONS } from './route';
import * as providerRaceData from './leaderboard-provider-race-data';
import {
  HISTORICAL_PROVIDER_RACE,
  LIVE_PROVIDER_RACE_START,
  providerRaceSchema,
} from './leaderboard-provider-race-data';

// The route leaves the current week out, and its `now()` is the database's, so
// the route tests start the live weeks one week before the real start: that week
// is always over, and stored rows of it are moved out of the historical weeks.
jest.mock('./leaderboard-provider-race-data', () => {
  const testLiveStart = '2026-11-23';
  const actual = jest.requireActual<typeof providerRaceData>('./leaderboard-provider-race-data');
  return {
    ...actual,
    LIVE_PROVIDER_RACE_START: testLiveStart,
    HISTORICAL_PROVIDER_RACE: actual.HISTORICAL_PROVIDER_RACE.filter(
      row => row.weekStart < testLiveStart
    ),
    actualData: actual,
  };
});
const actualData = (
  providerRaceData as typeof providerRaceData & { actualData: typeof providerRaceData }
).actualData;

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
const liveWeekStartMs = Date.parse(`${LIVE_PROVIDER_RACE_START}T00:00:00.000Z`);
const currentWeekStartMs = (() => {
  const now = new Date();
  return (
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) -
    ((now.getUTCDay() + 6) % 7) * DAY_MS
  );
})();
const liveWeekStart = LIVE_PROVIDER_RACE_START;
const liveWeekEnd = new Date(liveWeekStartMs + WEEK_MS).toISOString().slice(0, 10);
const liveWeekLastDay = new Date(liveWeekStartMs + WEEK_MS - DAY_MS).toISOString().slice(0, 10);

async function insertUsage(
  day: string,
  model: string | null,
  requestedModel: string | null,
  tokens: number
) {
  await insertUsageDaily({ day, model, requestedModel, inputTokens: tokens, outputTokens: 1 });
}

async function readLiveRows() {
  const response = await GET();
  expect(response.status).toBe(200);
  const rows = providerRaceSchema.parse(await response.json());
  return rows.slice(HISTORICAL_PROVIDER_RACE.length);
}

describe('GET /api/public/leaderboard-provider-race', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  test('serves the historical weeks with public cache and CORS headers', async () => {
    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('public');
    expect(response.headers.get('Cache-Control')).toContain('s-maxage=');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await response.json()).toEqual(HISTORICAL_PROVIDER_RACE);
  });

  test('sums complete live weeks by lab after the historical weeks', async () => {
    await recordUsageDays(liveWeekStart, liveWeekEnd);
    await insertUsage(liveWeekStart, 'nvidia/nemotron-3-ultra-550b-a55b:free', null, 99);
    await insertUsage(liveWeekLastDay, 'nvidia/nemotron-3.5-super-vl:free', 'openrouter/free', 49);
    await insertUsage(liveWeekStart, 'anthropic/claude-opus-5.5', null, 9);
    await insertUsage(liveWeekStart, null, 'deepseek/deepseek-v4.1-flash', 19);
    await insertUsage(liveWeekStart, 'acme/mystery', null, 4);
    await insertUsage(liveWeekStart, 's3://bucket/checkpoint', null, 1_000);

    expect(await readLiveRows()).toEqual([
      { weekStart: LIVE_PROVIDER_RACE_START, provider: 'NVIDIA', isOpenWeights: true, tokens: 150 },
      {
        weekStart: LIVE_PROVIDER_RACE_START,
        provider: 'DeepSeek',
        isOpenWeights: true,
        tokens: 20,
      },
      {
        weekStart: LIVE_PROVIDER_RACE_START,
        provider: 'Anthropic',
        isOpenWeights: false,
        tokens: 10,
      },
      { weekStart: LIVE_PROVIDER_RACE_START, provider: 'other', isOpenWeights: false, tokens: 5 },
    ]);
  });

  test('splits a lab by open weights', async () => {
    await recordUsageDays(liveWeekStart, liveWeekEnd);
    await insertUsage(liveWeekStart, 'zai/glm-5.3-flash', null, 29);
    await insertUsage(liveWeekStart, 'zai/glm-5.3-flashx', null, 39);

    expect(await readLiveRows()).toEqual([
      { weekStart: LIVE_PROVIDER_RACE_START, provider: 'Z.ai', isOpenWeights: false, tokens: 40 },
      { weekStart: LIVE_PROVIDER_RACE_START, provider: 'Z.ai', isOpenWeights: true, tokens: 30 },
    ]);
  });

  test('leaves out a week with a day missing from the rollup', async () => {
    await recordUsageDays(liveWeekStart, liveWeekLastDay);
    await insertUsage(liveWeekStart, 'anthropic/claude-opus-5.5', null, 9);

    expect(await readLiveRows()).toEqual([]);
  });

  test('leaves out usage before the first live week', async () => {
    const before = new Date(liveWeekStartMs - WEEK_MS).toISOString().slice(0, 10);
    await recordUsageDays(before, liveWeekEnd);
    await insertUsage(before, 'anthropic/claude-opus-5.5', null, 9);

    expect(await readLiveRows()).toEqual([]);
  });

  test('leaves out the current week', async () => {
    const currentWeekStart = new Date(currentWeekStartMs).toISOString().slice(0, 10);
    await recordUsageDays(
      currentWeekStart,
      new Date(currentWeekStartMs + WEEK_MS).toISOString().slice(0, 10)
    );
    await insertUsage(currentWeekStart, 'anthropic/claude-opus-5.5', null, 9);

    expect(await readLiveRows()).toEqual([]);
  });
});

describe('HISTORICAL_PROVIDER_RACE', () => {
  test('the route tests start the live weeks one week early', () => {
    expect(Date.parse(`${LIVE_PROVIDER_RACE_START}T00:00:00Z`) + WEEK_MS).toBe(
      Date.parse(`${actualData.LIVE_PROVIDER_RACE_START}T00:00:00Z`)
    );
  });


  test('matches the provider race schema', () => {
    const rows = providerRaceSchema.parse(actualData.HISTORICAL_PROVIDER_RACE);

    expect(rows.every(row => row.tokens > 0)).toBe(true);
  });

  test('covers contiguous weeks from 2025-06-30 up to the first live week', () => {
    const weeks = [...new Set(actualData.HISTORICAL_PROVIDER_RACE.map(row => row.weekStart))];

    expect(weeks[0]).toBe('2025-06-30');
    weeks.forEach((week, index) => {
      expect(new Date(`${week}T00:00:00Z`).getTime()).toBe(
        new Date('2025-06-30T00:00:00Z').getTime() + index * WEEK_MS
      );
    });
    expect(Date.parse(`${weeks.at(-1)}T00:00:00Z`) + WEEK_MS).toBe(Date.parse(`${actualData.LIVE_PROVIDER_RACE_START}T00:00:00Z`));
  });

  test('has one row per week, provider and open-weights group', () => {
    const keys = actualData.HISTORICAL_PROVIDER_RACE.map(
      row => `${row.weekStart}|${row.provider}|${row.isOpenWeights}`
    );

    expect(new Set(keys).size).toBe(keys.length);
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
