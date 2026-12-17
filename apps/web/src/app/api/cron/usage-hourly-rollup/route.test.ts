import { NextRequest } from 'next/server';

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    execute: jest.fn(async () => ({ rows: [{ now_ms: Date.parse('2026-11-10T08:59:00Z') }] })),
  },
}));
jest.mock('@/lib/usage-hourly-rollup', () => ({
  buildUsageHourlyHours: jest.fn(),
}));
jest.mock('@/lib/usage-daily-rollup', () => ({
  buildUsageDailyDays: jest.fn(),
}));
jest.mock('@/lib/cron-run-lock', () => ({
  withCronRunLock: jest.fn(),
}));
const mockSentryLog = jest.fn();
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: jest.fn(() => mockSentryLog),
  logExceptInTest: jest.fn(),
  warnExceptInTest: jest.fn(),
}));

import type { UsageHourlyBuildSummary } from '@/lib/usage-hourly-rollup';
import { buildUsageHourlyHours } from '@/lib/usage-hourly-rollup';
import type { UsageDailyBuildSummary } from '@/lib/usage-daily-rollup';
import { buildUsageDailyDays } from '@/lib/usage-daily-rollup';
import { withCronRunLock, type CronRunLockResult } from '@/lib/cron-run-lock';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { logExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { GET, maxDuration } from './route';

const mockBuild = jest.mocked(buildUsageHourlyHours);
const mockBuildDaily = jest.mocked(buildUsageDailyDays);
const mockLock = jest.mocked(withCronRunLock);

function request(secret: string): NextRequest {
  return new NextRequest('http://localhost:3000/api/cron/usage-hourly-rollup', {
    headers: { authorization: `Bearer ${secret}` },
  });
}

function summary(overrides: Partial<UsageHourlyBuildSummary> = {}) {
  return {
    built: [
      {
        hourStart: '2026-11-10T08:00:00.000Z',
        rows: 42,
        skippedRows: 0,
        salesDemoRows: 0,
        userlessRows: 0,
        durationMs: 2_500,
        slices: 12,
        slowestSliceMs: 300,
      },
    ],
    failed: [],
    overBudget: [],
    remaining: [],
    stoppedBy: null,
    durationMs: 2_600,
    ...overrides,
  } satisfies UsageHourlyBuildSummary;
}

function dailySummary(overrides: Partial<UsageDailyBuildSummary> = {}) {
  return {
    built: [{ day: '2026-11-09', rows: 1_200, durationMs: 4_000 }],
    failed: [],
    remaining: [],
    stoppedBy: null,
    durationMs: 4_100,
    ...overrides,
  } satisfies UsageDailyBuildSummary;
}

function loggedLine(logger: jest.Mock): unknown {
  const [line] = logger.mock.calls[0] as [string];
  return JSON.parse(line);
}

describe('GET /api/cron/usage-hourly-rollup', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockBuild.mockResolvedValue(summary());
    mockBuildDaily.mockResolvedValue(dailySummary());
    mockLock.mockImplementation((async (
      _name: string,
      _ttlMs: number,
      run: () => Promise<unknown>
    ) => ({
      locked: false,
      value: await run(),
    })) as unknown as typeof withCronRunLock);
  });

  test('rejects invalid cron authorization', async () => {
    const response = await GET(request('wrong-secret'));

    expect(response.status).toBe(401);
    expect(mockLock).not.toHaveBeenCalled();
    expect(db.execute).not.toHaveBeenCalled();
    expect(mockBuild).not.toHaveBeenCalled();
    expect(mockBuildDaily).not.toHaveBeenCalled();
  });

  test('holds the run lock for longer than the function can run', async () => {
    await GET(request('cron-secret'));

    expect(mockLock).toHaveBeenCalledTimes(1);
    const [name, ttlMs] = mockLock.mock.calls[0];
    expect(name).toBe('usage-hourly-rollup');
    expect(ttlMs).toBeGreaterThan(maxDuration * 1000);
  });

  test('skips the run with a 200 while a previous run holds the lock', async () => {
    mockLock.mockResolvedValue({ locked: true } satisfies CronRunLockResult<never>);

    const response = await GET(request('cron-secret'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      summary: { skipped: 'locked' },
    });
    expect(db.execute).not.toHaveBeenCalled();
    expect(mockBuild).not.toHaveBeenCalled();
    expect(mockBuildDaily).not.toHaveBeenCalled();
    expect(loggedLine(jest.mocked(logExceptInTest))).toEqual({
      type: 'usage_hourly_rollup',
      skipped: 'locked',
    });
    expect(warnExceptInTest).not.toHaveBeenCalled();
  });

  test('logs a warning when the run stopped for lack of budget to start another hour', async () => {
    mockBuild.mockResolvedValue(
      summary({ remaining: ['2026-11-10T09:00:00.000Z'], stoppedBy: 'insufficient_budget' })
    );

    await GET(request('cron-secret'));

    expect(loggedLine(jest.mocked(warnExceptInTest))).toMatchObject({
      remainingCount: 1,
      stoppedBy: 'insufficient_budget',
    });
    expect(logExceptInTest).not.toHaveBeenCalled();
  });

  test('uses primary time for hour eligibility and local time for the function deadline', async () => {
    const before = Date.now();
    const response = await GET(request('cron-secret'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      summary: { built: [{ hourStart: '2026-11-10T08:00:00.000Z', rows: 42 }], remaining: [] },
    });
    const [options] = mockBuild.mock.calls[0];
    expect(options.db).toBe(db);
    expect(options.now).toEqual(new Date('2026-11-10T08:59:00Z'));
    expect(options.deadline).toBeGreaterThan(before);
    expect(options.deadline).toBeLessThan(before + maxDuration * 1000 - 60_000);
    expect(loggedLine(jest.mocked(logExceptInTest))).toEqual({
      type: 'usage_hourly_rollup',
      ...summary(),
      builtCount: 1,
      failedCount: 0,
      overBudgetCount: 0,
      remainingCount: 0,
      daily: {
        ...dailySummary(),
        builtCount: 1,
        failedCount: 0,
        remainingCount: 0,
      },
    });
    expect(warnExceptInTest).not.toHaveBeenCalled();
    expect(mockSentryLog).not.toHaveBeenCalled();
  });

  test('builds the days after the hours, on the primary with the same deadline', async () => {
    const order: string[] = [];
    mockBuild.mockImplementation(async () => {
      order.push('hourly');
      return summary();
    });
    mockBuildDaily.mockImplementation(async () => {
      order.push('daily');
      return dailySummary();
    });

    const response = await GET(request('cron-secret'));

    expect(order).toEqual(['hourly', 'daily']);
    expect(mockBuildDaily).toHaveBeenCalledTimes(1);
    const [hourlyOptions] = mockBuild.mock.calls[0];
    const [dailyOptions] = mockBuildDaily.mock.calls[0];
    expect(dailyOptions.db).toBe(db);
    expect(dailyOptions.deadline).toBe(hourlyOptions.deadline);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      summary: {
        daily: {
          built: [{ day: '2026-11-09', rows: 1_200 }],
          builtCount: 1,
          failed: [],
          failedCount: 0,
          remaining: [],
          remainingCount: 0,
          stoppedBy: null,
        },
      },
    });
  });

  test('does not warn about days left for the next run', async () => {
    mockBuildDaily.mockResolvedValue(
      dailySummary({ remaining: ['2026-11-08', '2026-11-07'], stoppedBy: 'insufficient_budget' })
    );

    await GET(request('cron-secret'));

    expect(loggedLine(jest.mocked(logExceptInTest))).toMatchObject({
      daily: {
        remaining: ['2026-11-08', '2026-11-07'],
        remainingCount: 2,
        stoppedBy: 'insufficient_budget',
      },
    });
    expect(warnExceptInTest).not.toHaveBeenCalled();
  });

  test('logs a warning when a day failed', async () => {
    mockBuildDaily.mockResolvedValue(dailySummary({ failed: ['2026-11-09'] }));

    const response = await GET(request('cron-secret'));

    expect(response.status).toBe(200);
    expect(loggedLine(jest.mocked(warnExceptInTest))).toMatchObject({
      type: 'usage_hourly_rollup',
      failedCount: 0,
      daily: { failed: ['2026-11-09'], failedCount: 1 },
    });
    expect(logExceptInTest).not.toHaveBeenCalled();
    expect(mockSentryLog).not.toHaveBeenCalled();
  });

  test('lists only the first days of each daily list, with the full counts', async () => {
    const days = Array.from({ length: 700 }, (_, index) =>
      new Date(Date.UTC(2025, 3, 1) + index * 86_400_000).toISOString().slice(0, 10)
    );
    const built = days.slice(0, 100).map(day => ({ day, rows: 10, durationMs: 1 }));
    mockBuildDaily.mockResolvedValue(
      dailySummary({ built, failed: days, remaining: days, stoppedBy: 'deadline' })
    );

    const response = await GET(request('cron-secret'));

    type Reported = {
      daily: {
        built: unknown[];
        builtCount: number;
        failed: string[];
        failedCount: number;
        remaining: string[];
        remainingCount: number;
      };
    };
    const [line] = jest.mocked(warnExceptInTest).mock.calls[0] as [string];
    const body = (await response.json()) as { summary: Reported };
    for (const { daily } of [JSON.parse(line) as Reported, body.summary]) {
      expect(daily.built).toEqual(built.slice(0, 10));
      expect(daily.builtCount).toBe(100);
      expect(daily.failed).toEqual(days.slice(0, 10));
      expect(daily.failedCount).toBe(700);
      expect(daily.remaining).toEqual(days.slice(0, 10));
      expect(daily.remainingCount).toBe(700);
    }
  });

  test('logs a warning when the run stopped at its deadline', async () => {
    mockBuild.mockResolvedValue(
      summary({ remaining: ['2026-11-10T09:00:00.000Z'], stoppedBy: 'deadline' })
    );

    await GET(request('cron-secret'));

    expect(loggedLine(jest.mocked(warnExceptInTest))).toMatchObject({
      remaining: ['2026-11-10T09:00:00.000Z'],
      remainingCount: 1,
      stoppedBy: 'deadline',
    });
    expect(logExceptInTest).not.toHaveBeenCalled();
  });

  test('lists only the first hours of each list in the log and response, with the full counts', async () => {
    const hours = Array.from({ length: 14_000 }, (_, index) =>
      new Date(Date.UTC(2025, 3, 1) + index * 3_600_000).toISOString()
    );
    const built = hours.slice(0, 500).map(hourStart => ({
      ...summary().built[0],
      hourStart,
    }));
    mockBuild.mockResolvedValue(
      summary({
        built,
        failed: hours,
        overBudget: hours.slice(0, 2_000),
        remaining: hours,
        stoppedBy: 'deadline',
      })
    );

    const response = await GET(request('cron-secret'));

    type Reported = {
      built: unknown[];
      builtCount: number;
      failed: string[];
      failedCount: number;
      overBudget: string[];
      overBudgetCount: number;
      remaining: string[];
      remainingCount: number;
    };
    const [line] = jest.mocked(warnExceptInTest).mock.calls[0] as [string];
    expect(line.length).toBeLessThan(5_000);
    const body = (await response.json()) as { summary: Reported };
    for (const reported of [JSON.parse(line) as Reported, body.summary]) {
      expect(reported.built).toEqual(built.slice(0, 10));
      expect(reported.builtCount).toBe(500);
      expect(reported.failed).toEqual(hours.slice(0, 10));
      expect(reported.failedCount).toBe(14_000);
      expect(reported.overBudget).toEqual(hours.slice(0, 10));
      expect(reported.overBudgetCount).toBe(2_000);
      expect(reported.remaining).toEqual(hours.slice(0, 10));
      expect(reported.remainingCount).toBe(14_000);
    }
  });

  test('logs a warning when an hour failed', async () => {
    mockBuild.mockResolvedValue(summary({ failed: ['2026-11-10T07:00:00.000Z'] }));

    const response = await GET(request('cron-secret'));

    expect(response.status).toBe(200);
    expect(loggedLine(jest.mocked(warnExceptInTest))).toMatchObject({
      failed: ['2026-11-10T07:00:00.000Z'],
      failedCount: 1,
    });
    expect(mockSentryLog).not.toHaveBeenCalled();
  });
});
