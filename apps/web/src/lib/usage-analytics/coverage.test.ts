import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';

import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  AUTO_ROUTING_SAVINGS_START,
  autoRoutingSavingsStart,
} from '@/lib/auto-routing-usage-hourly-rollup';
import {
  clearUsageCoverageCacheForTest,
  getAutoRoutingUsageCoverage,
  getUsageCoverage,
} from '@/lib/usage-analytics/coverage';
import { withUsageReadScope } from '@/lib/usage-analytics/read-scope';
import { USAGE_HOURLY_START } from '@/lib/usage-hourly-rollup';
import { recordUsageHours } from '@/tests/helpers/usage-hourly.helper';

let logSpy: jest.SpiedFunction<typeof console.log>;

async function forgetHour(hour: string): Promise<void> {
  await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour = ${hour}::timestamptz`);
}

async function recordAutoRoutingUsageHours(from: string, to: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO auto_routing_usage_hourly_hours (hour, rows)
    SELECT hour, 0
    FROM generate_series(${from}::timestamptz, ${to}::timestamptz - interval '1 hour', interval '1 hour') AS hour
  `);
}

function loggedQueryLabels(): unknown[] {
  return logSpy.mock.calls.map(
    ([line]) => (JSON.parse(String(line)) as { queryLabel: unknown }).queryLabel
  );
}

beforeEach(async () => {
  await cleanupDbForTest();
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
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

  test('reads only general markers and logs the general label', async () => {
    await recordAutoRoutingUsageHours('2026-11-01T00:00:00.000Z', '2026-11-02T00:00:00.000Z');

    await expect(getUsageCoverage()).resolves.toBeNull();
    expect(loggedQueryLabels()).toEqual(['coverage']);
  });

  test('loads coverage even under an elapsed read-scope deadline', async () => {
    await recordUsageHours('2026-11-01T00:00:00.000Z', '2026-12-15T12:00:00.000Z');

    await expect(
      withUsageReadScope(() => getUsageCoverage(), {
        now: () => 1000,
        deadlineAt: 1000,
      })
    ).resolves.toEqual({
      startDate: '2026-11-01T00:00:00.000Z',
      endDate: '2026-12-15T12:00:00.000Z',
    });
  });
});

describe('getAutoRoutingUsageCoverage', () => {
  test('is null when no routing hour is recorded, even with general coverage', async () => {
    await recordUsageHours('2026-11-01T00:00:00.000Z', '2026-12-15T12:00:00.000Z');

    await expect(getAutoRoutingUsageCoverage()).resolves.toBeNull();
    expect(loggedQueryLabels()).toEqual(['routing_usage_coverage']);
  });

  test('starts after the latest missing routing hour, independently of general markers', async () => {
    await recordUsageHours('2026-11-01T00:00:00.000Z', '2026-11-03T00:00:00.000Z');
    await recordAutoRoutingUsageHours('2026-11-01T00:00:00.000Z', '2026-11-01T10:00:00.000Z');
    await recordAutoRoutingUsageHours('2026-11-01T11:00:00.000Z', '2026-11-02T05:00:00.000Z');

    await expect(getAutoRoutingUsageCoverage()).resolves.toEqual({
      startDate: '2026-11-01T11:00:00.000Z',
      endDate: '2026-11-02T05:00:00.000Z',
    });
    await expect(getUsageCoverage()).resolves.toEqual({
      startDate: '2026-11-01T00:00:00.000Z',
      endDate: '2026-11-03T00:00:00.000Z',
    });
  });

  test('ignores routing hours recorded before the rollup start', async () => {
    const rollupStartMs = Date.parse(USAGE_HOURLY_START);
    const hourBefore = new Date(rollupStartMs - 60 * 60 * 1000).toISOString();
    const dayAfter = new Date(rollupStartMs + 24 * 60 * 60 * 1000).toISOString();
    await recordAutoRoutingUsageHours(hourBefore, dayAfter);

    await expect(getAutoRoutingUsageCoverage()).resolves.toEqual({
      startDate: USAGE_HOURLY_START,
      endDate: dayAfter,
    });
  });

  test('reads only routing hours, even when general hours fill the routing gap', async () => {
    await recordUsageHours('2026-11-01T00:00:00.000Z', '2026-11-10T00:00:00.000Z');
    await recordAutoRoutingUsageHours('2026-11-01T00:00:00.000Z', '2026-11-01T06:00:00.000Z');
    await recordAutoRoutingUsageHours('2026-11-01T07:00:00.000Z', '2026-11-01T10:00:00.000Z');

    await expect(getAutoRoutingUsageCoverage()).resolves.toEqual({
      startDate: '2026-11-01T07:00:00.000Z',
      endDate: '2026-11-01T10:00:00.000Z',
    });
    expect(loggedQueryLabels()).toEqual(['routing_usage_coverage']);
  });

  test('is read fresh and leaves the general coverage cache untouched', async () => {
    await recordUsageHours('2026-11-01T00:00:00.000Z', '2026-11-02T00:00:00.000Z');
    await expect(getUsageCoverage()).resolves.toMatchObject({
      endDate: '2026-11-02T00:00:00.000Z',
    });
    await recordAutoRoutingUsageHours('2026-11-01T00:00:00.000Z', '2026-11-01T06:00:00.000Z');
    await expect(getAutoRoutingUsageCoverage()).resolves.toMatchObject({
      endDate: '2026-11-01T06:00:00.000Z',
    });

    await recordAutoRoutingUsageHours('2026-11-01T06:00:00.000Z', '2026-11-01T07:00:00.000Z');
    await recordUsageHours('2026-11-02T00:00:00.000Z', '2026-11-02T01:00:00.000Z');
    await expect(getAutoRoutingUsageCoverage()).resolves.toMatchObject({
      endDate: '2026-11-01T07:00:00.000Z',
    });
    await expect(getUsageCoverage()).resolves.toMatchObject({
      endDate: '2026-11-02T00:00:00.000Z',
    });
    expect(loggedQueryLabels()).toEqual([
      'coverage',
      'routing_usage_coverage',
      'routing_usage_coverage',
    ]);
  });
});

describe('autoRoutingSavingsStart', () => {
  test('starts savings at the later of the cutoff and routing coverage', async () => {
    expect(AUTO_ROUTING_SAVINGS_START).toBe('2026-12-04T00:00:00.000Z');
    await recordAutoRoutingUsageHours('2026-12-06T00:00:00.000Z', '2026-12-10T00:00:00.000Z');
    await expect(getAutoRoutingUsageCoverage().then(autoRoutingSavingsStart)).resolves.toBe(
      '2026-12-06T00:00:00.000Z'
    );

    await recordAutoRoutingUsageHours('2026-11-20T00:00:00.000Z', '2026-12-06T00:00:00.000Z');
    await expect(getAutoRoutingUsageCoverage().then(autoRoutingSavingsStart)).resolves.toBe(
      AUTO_ROUTING_SAVINGS_START
    );
  });

  test('has no start without routing coverage after the cutoff', async () => {
    expect(autoRoutingSavingsStart(null)).toBeNull();
    await recordAutoRoutingUsageHours('2026-11-20T00:00:00.000Z', '2026-12-04T00:00:00.000Z');
    await expect(getAutoRoutingUsageCoverage().then(autoRoutingSavingsStart)).resolves.toBeNull();
  });
});
