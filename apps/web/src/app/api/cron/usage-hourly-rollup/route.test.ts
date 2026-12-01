import { NextRequest } from 'next/server';

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});
jest.mock('@/lib/usage-hourly-rollup', () => ({
  buildUsageHourlyHours: jest.fn(),
}));
const mockSentryLog = jest.fn();
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: jest.fn(() => mockSentryLog),
  logExceptInTest: jest.fn(),
  warnExceptInTest: jest.fn(),
}));

import type { UsageHourlyBuildSummary } from '@/lib/usage-hourly-rollup';
import { buildUsageHourlyHours } from '@/lib/usage-hourly-rollup';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { logExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { GET, maxDuration } from './route';

const mockBuild = jest.mocked(buildUsageHourlyHours);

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

function loggedLine(logger: jest.Mock): unknown {
  const [line] = logger.mock.calls[0] as [string];
  return JSON.parse(line);
}

describe('GET /api/cron/usage-hourly-rollup', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockBuild.mockResolvedValue(summary());
  });

  test('rejects invalid cron authorization', async () => {
    const response = await GET(request('wrong-secret'));

    expect(response.status).toBe(401);
    expect(mockBuild).not.toHaveBeenCalled();
  });

  test('builds on the primary within a deadline inside the function duration', async () => {
    const before = Date.now();
    const response = await GET(request('cron-secret'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      summary: { built: [{ hourStart: '2026-11-10T08:00:00.000Z', rows: 42 }], remaining: [] },
    });
    const [options] = mockBuild.mock.calls[0];
    expect(options.db).toBe(db);
    expect(options.deadline).toBeGreaterThan(before);
    expect(options.deadline).toBeLessThan(before + maxDuration * 1000 - 60_000);
    expect(loggedLine(jest.mocked(logExceptInTest))).toEqual({
      type: 'usage_hourly_rollup',
      ...summary(),
      remainingCount: 0,
    });
    expect(warnExceptInTest).not.toHaveBeenCalled();
    expect(mockSentryLog).not.toHaveBeenCalled();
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

  test('lists only the next remaining hours in the log and response, with the full count', async () => {
    const remaining = Array.from({ length: 14_000 }, (_, index) =>
      new Date(Date.UTC(2026, 10, 1) + index * 3_600_000).toISOString()
    );
    mockBuild.mockResolvedValue(summary({ remaining, stoppedBy: 'deadline' }));

    const response = await GET(request('cron-secret'));

    const logged = loggedLine(jest.mocked(warnExceptInTest)) as {
      remaining: string[];
      remainingCount: number;
    };
    expect(logged.remaining).toEqual(remaining.slice(0, 10));
    expect(logged.remainingCount).toBe(14_000);
    const [line] = jest.mocked(warnExceptInTest).mock.calls[0] as [string];
    expect(line.length).toBeLessThan(2_000);
    const body = (await response.json()) as { summary: typeof logged };
    expect(body.summary.remaining).toEqual(remaining.slice(0, 10));
    expect(body.summary.remainingCount).toBe(14_000);
  });

  test('logs a warning when an hour failed', async () => {
    mockBuild.mockResolvedValue(summary({ failed: ['2026-11-10T07:00:00.000Z'] }));

    const response = await GET(request('cron-secret'));

    expect(response.status).toBe(200);
    expect(loggedLine(jest.mocked(warnExceptInTest))).toMatchObject({
      failed: ['2026-11-10T07:00:00.000Z'],
    });
    expect(mockSentryLog).not.toHaveBeenCalled();
  });
});
