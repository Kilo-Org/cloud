import { describe, test, expect, beforeEach } from '@jest/globals';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { insertUsageHourly, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import { GET, OPTIONS } from './route';
import {
  HISTORICAL_PROVIDER_RACE,
  LIVE_PROVIDER_RACE_START,
  providerRaceSchema,
} from './leaderboard-provider-race-data';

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
const liveWeekStart = new Date(liveWeekStartMs).toISOString();
const liveWeekEnd = new Date(liveWeekStartMs + WEEK_MS).toISOString();
const liveWeekLastHour = new Date(liveWeekStartMs + WEEK_MS - 3_600_000).toISOString();

async function insertUsage(
  hour: string,
  model: string | null,
  requestedModel: string | null,
  tokens: number
) {
  await insertUsageHourly({ hour, model, requestedModel, inputTokens: tokens, outputTokens: 1 });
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
    await recordUsageHours(liveWeekStart, liveWeekEnd);
    await insertUsage(liveWeekStart, 'nvidia/nemotron-3-ultra-550b-a55b:free', null, 99);
    await insertUsage(liveWeekLastHour, 'nvidia/nemotron-3.5-super-vl:free', 'openrouter/free', 49);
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
    await recordUsageHours(liveWeekStart, liveWeekEnd);
    await insertUsage(liveWeekStart, 'zai/glm-5.3-flash', null, 29);
    await insertUsage(liveWeekStart, 'zai/glm-5.3-flashx', null, 39);

    expect(await readLiveRows()).toEqual([
      { weekStart: LIVE_PROVIDER_RACE_START, provider: 'Z.ai', isOpenWeights: false, tokens: 40 },
      { weekStart: LIVE_PROVIDER_RACE_START, provider: 'Z.ai', isOpenWeights: true, tokens: 30 },
    ]);
  });

  test('leaves out a week with an hour missing from the rollup', async () => {
    await recordUsageHours(liveWeekStart, liveWeekLastHour);
    await insertUsage(liveWeekStart, 'anthropic/claude-opus-5.5', null, 9);

    expect(await readLiveRows()).toEqual([]);
  });

  test('leaves out usage before the first live week', async () => {
    const before = new Date(liveWeekStartMs - WEEK_MS).toISOString();
    await recordUsageHours(before, liveWeekEnd);
    await insertUsage(before, 'anthropic/claude-opus-5.5', null, 9);

    expect(await readLiveRows()).toEqual([]);
  });

  test('leaves out the current week', async () => {
    const now = new Date();
    const currentWeekStartMs =
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) -
      ((now.getUTCDay() + 6) % 7) * DAY_MS;
    const currentWeekStart = new Date(currentWeekStartMs).toISOString();
    await recordUsageHours(currentWeekStart, new Date(currentWeekStartMs + WEEK_MS).toISOString());
    await insertUsage(currentWeekStart, 'anthropic/claude-opus-5.5', null, 9);

    expect(await readLiveRows()).toEqual([]);
  });
});

describe('HISTORICAL_PROVIDER_RACE', () => {
  test('matches the provider race schema', () => {
    const rows = providerRaceSchema.parse(HISTORICAL_PROVIDER_RACE);

    expect(rows.every(row => row.tokens > 0)).toBe(true);
  });

  test('covers contiguous weeks from 2025-06-30 up to the first live week', () => {
    const weeks = [...new Set(HISTORICAL_PROVIDER_RACE.map(row => row.weekStart))];

    expect(weeks[0]).toBe('2025-06-30');
    weeks.forEach((week, index) => {
      expect(new Date(`${week}T00:00:00Z`).getTime()).toBe(
        new Date('2025-06-30T00:00:00Z').getTime() + index * WEEK_MS
      );
    });
    expect(Date.parse(`${weeks.at(-1)}T00:00:00Z`) + WEEK_MS).toBe(liveWeekStartMs);
  });

  test('has one row per week, provider and open-weights group', () => {
    const keys = HISTORICAL_PROVIDER_RACE.map(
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
