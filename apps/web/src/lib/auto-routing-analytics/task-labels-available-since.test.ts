import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';

import { auto_routing_usage_hourly_hours, usage_hourly_hours } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import { getTaskLabelsAvailableSince } from './task-labels-available-since';

const BUILT_FROM = '2026-11-01T00:00:00.000Z';
const BUILT_UNTIL = '2026-12-15T12:00:00.000Z';
const HOUR_10 = '2026-11-10T10:00:00.000Z';
const HOUR_11 = '2026-11-10T11:00:00.000Z';
const HOUR_12 = '2026-11-10T12:00:00.000Z';
const ROUTE = 'autoRoutingAnalytics.getTable';

/** Records the routing build of `hour` as compared with the current general build. */
async function recordRoutingHourComparison(hour: string, matches = true) {
  await db.insert(auto_routing_usage_hourly_hours).values({
    hour,
    rows: 1,
    general_usage_built_at: sql`(SELECT built_at FROM ${usage_hourly_hours} WHERE hour = ${hour})`,
    general_usage_matches: matches,
  });
}

beforeEach(async () => {
  await cleanupDbForTest();
  clearUsageCoverageCacheForTest();
  await recordUsageHours(BUILT_FROM, BUILT_UNTIL);
});

afterEach(() => {
  clearUsageCoverageCacheForTest();
});

describe('getTaskLabelsAvailableSince', () => {
  test('is the earliest verified hour', async () => {
    await recordRoutingHourComparison(HOUR_12);
    await recordRoutingHourComparison(HOUR_11);

    await expect(getTaskLabelsAvailableSince(ROUTE)).resolves.toBe(HOUR_11);
  });

  test('skips earlier hours whose check failed or is missing', async () => {
    await recordRoutingHourComparison(HOUR_10, false);
    await recordRoutingHourComparison(HOUR_12);

    await expect(getTaskLabelsAvailableSince(ROUTE)).resolves.toBe(HOUR_12);
  });

  test('moves to the next verified hour when the earliest one goes stale', async () => {
    await recordRoutingHourComparison(HOUR_10);
    await recordRoutingHourComparison(HOUR_11);
    await expect(getTaskLabelsAvailableSince(ROUTE)).resolves.toBe(HOUR_10);

    await db
      .update(usage_hourly_hours)
      .set({ built_at: sql`${usage_hourly_hours.built_at} + interval '1 minute'` })
      .where(eq(usage_hourly_hours.hour, HOUR_10));

    await expect(getTaskLabelsAvailableSince(ROUTE)).resolves.toBe(HOUR_11);
  });

  test('is null when no hour was ever verified', async () => {
    await expect(getTaskLabelsAvailableSince(ROUTE)).resolves.toBeNull();

    await recordRoutingHourComparison(HOUR_10, false);
    await recordRoutingHourComparison(HOUR_11, false);

    await expect(getTaskLabelsAvailableSince(ROUTE)).resolves.toBeNull();
  });

  test('is the coverage start when that hour is verified', async () => {
    await recordRoutingHourComparison(BUILT_FROM);
    await recordRoutingHourComparison(HOUR_11);

    await expect(getTaskLabelsAvailableSince(ROUTE)).resolves.toBe(BUILT_FROM);
  });

  test('is a later verified hour when the coverage start is not verified', async () => {
    await recordRoutingHourComparison(BUILT_FROM, false);
    await recordRoutingHourComparison(HOUR_11);

    await expect(getTaskLabelsAvailableSince(ROUTE)).resolves.toBe(HOUR_11);
  });

  test('ignores verified hours before the start of general usage coverage', async () => {
    // An isolated built hour before a gap is outside general coverage.
    const isolatedHour = '2026-10-01T05:00:00.000Z';
    await recordUsageHours(isolatedHour, '2026-10-01T06:00:00.000Z');
    await recordRoutingHourComparison(isolatedHour);
    await recordRoutingHourComparison(HOUR_11);

    await expect(getTaskLabelsAvailableSince(ROUTE)).resolves.toBe(HOUR_11);
  });

  test('is null when the only verified hour is before a coverage gap', async () => {
    const isolatedHour = '2026-10-01T05:00:00.000Z';
    await recordUsageHours(isolatedHour, '2026-10-01T06:00:00.000Z');
    await recordRoutingHourComparison(isolatedHour);

    await expect(getTaskLabelsAvailableSince(ROUTE)).resolves.toBeNull();
  });
});
