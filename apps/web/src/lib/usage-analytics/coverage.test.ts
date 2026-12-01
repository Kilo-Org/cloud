import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';

import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { clearUsageCoverageCacheForTest, getUsageCoverage } from '@/lib/usage-analytics/coverage';
import { USAGE_HOURLY_START } from '@/lib/usage-hourly-rollup';
import { recordUsageHours } from '@/tests/helpers/usage-hourly.helper';

async function forgetHour(hour: string): Promise<void> {
  await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour = ${hour}::timestamptz`);
}

beforeEach(async () => {
  await cleanupDbForTest();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  clearUsageCoverageCacheForTest();
});

afterEach(() => {
  jest.restoreAllMocks();
  clearUsageCoverageCacheForTest();
});

describe('getUsageCoverage', () => {
  test('is null when nothing is recorded', async () => {
    await expect(getUsageCoverage()).resolves.toBeNull();
  });

  test('covers every recorded hour and ends one hour after the latest', async () => {
    await recordUsageHours('2026-11-01T00:00:00.000Z', '2026-12-15T12:00:00.000Z');

    await expect(getUsageCoverage()).resolves.toEqual({
      startDate: '2026-11-01T00:00:00.000Z',
      endDate: '2026-12-15T12:00:00.000Z',
    });
  });

  test('starts after the latest missing hour, at any hour of the day', async () => {
    await recordUsageHours('2026-11-01T00:00:00.000Z', '2026-12-15T12:00:00.000Z');
    await forgetHour('2026-11-20T00:00:00.000Z');
    await forgetHour('2026-12-03T06:00:00.000Z');

    await expect(getUsageCoverage()).resolves.toEqual({
      startDate: '2026-12-03T07:00:00.000Z',
      endDate: '2026-12-15T12:00:00.000Z',
    });
  });

  test('uses a partial backfill that is contiguous with the latest hour', async () => {
    // The builder works newest first, so a backfill grows backwards from the latest hour.
    await recordUsageHours('2026-11-28T15:00:00.000Z', '2026-12-01T05:00:00.000Z');

    await expect(getUsageCoverage()).resolves.toEqual({
      startDate: '2026-11-28T15:00:00.000Z',
      endDate: '2026-12-01T05:00:00.000Z',
    });
  });

  test('covers only the latest hour when the hour before it is missing', async () => {
    await recordUsageHours('2026-11-01T00:00:00.000Z', '2026-12-15T10:00:00.000Z');
    await recordUsageHours('2026-12-15T11:00:00.000Z', '2026-12-15T12:00:00.000Z');

    await expect(getUsageCoverage()).resolves.toEqual({
      startDate: '2026-12-15T11:00:00.000Z',
      endDate: '2026-12-15T12:00:00.000Z',
    });
  });

  test('ignores hours recorded before the rollup start', async () => {
    const rollupStartMs = Date.parse(USAGE_HOURLY_START);
    const hourBefore = new Date(rollupStartMs - 60 * 60 * 1000).toISOString();
    const dayAfter = new Date(rollupStartMs + 24 * 60 * 60 * 1000).toISOString();
    await db.execute(
      sql`INSERT INTO usage_hourly_hours (hour, rows) VALUES (${hourBefore}::timestamptz, 0)`
    );
    await recordUsageHours(USAGE_HOURLY_START, dayAfter);

    await expect(getUsageCoverage()).resolves.toEqual({
      startDate: USAGE_HOURLY_START,
      endDate: dayAfter,
    });
  });

  test('is cached for a few minutes, then reloaded', async () => {
    const now = Date.parse('2026-12-15T12:30:00.000Z');
    jest.spyOn(Date, 'now').mockReturnValue(now);
    await recordUsageHours('2026-11-01T00:00:00.000Z', '2026-12-15T12:00:00.000Z');
    await expect(getUsageCoverage()).resolves.toMatchObject({
      endDate: '2026-12-15T12:00:00.000Z',
    });

    await recordUsageHours('2026-12-15T12:00:00.000Z', '2026-12-15T13:00:00.000Z');
    await expect(getUsageCoverage()).resolves.toMatchObject({
      endDate: '2026-12-15T12:00:00.000Z',
    });

    jest.spyOn(Date, 'now').mockReturnValue(now + 6 * 60 * 1000);
    await expect(getUsageCoverage()).resolves.toMatchObject({
      endDate: '2026-12-15T13:00:00.000Z',
    });
  });
});
