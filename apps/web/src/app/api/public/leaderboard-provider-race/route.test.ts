import { describe, test, expect, jest } from '@jest/globals';
import { GET, OPTIONS } from './route';
import { FROZEN_PROVIDER_RACE, providerRaceSchema } from './leaderboard-provider-race-data';

jest.mock('@/lib/snowflake', () => ({
  resolveSnowflakeConfig: jest.fn(),
  getMissingSnowflakeEnvKeys: jest.fn(() => []),
  executeSnowflakeStatement: jest.fn(),
}));

const DAY_MS = 24 * 60 * 60 * 1000;

describe('GET /api/public/leaderboard-provider-race', () => {
  test('returns the frozen snapshot with public cache and CORS headers', async () => {
    const response = GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('public');
    expect(response.headers.get('Cache-Control')).toContain('s-maxage=');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await response.json()).toEqual(FROZEN_PROVIDER_RACE);
  });

  test('response matches the provider race schema', async () => {
    const body = await GET().json();

    const rows = providerRaceSchema.parse(body);

    expect(rows).toHaveLength(3330);
    expect(rows.every(row => row.tokens > 0)).toBe(true);
  });

  test('covers contiguous weeks from 2025-06-30 through 2026-11-16', () => {
    const weeks = [...new Set(FROZEN_PROVIDER_RACE.map(row => row.weekStart))];

    expect(weeks).toHaveLength(73);
    expect(weeks[0]).toBe('2025-06-30');
    expect(weeks.at(-1)).toBe('2026-11-16');
    weeks.forEach((week, index) => {
      expect(new Date(`${week}T00:00:00Z`).getTime()).toBe(
        new Date('2025-06-30T00:00:00Z').getTime() + index * 7 * DAY_MS
      );
    });
  });

  test('has one row per week, provider and open-weights group', () => {
    const keys = FROZEN_PROVIDER_RACE.map(
      row => `${row.weekStart}|${row.provider}|${row.isOpenWeights}`
    );

    expect(new Set(keys).size).toBe(keys.length);
  });

  test('does not query Snowflake', async () => {
    const snowflake = await import('@/lib/snowflake');

    GET();

    expect(snowflake.resolveSnowflakeConfig).not.toHaveBeenCalled();
    expect(snowflake.executeSnowflakeStatement).not.toHaveBeenCalled();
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
