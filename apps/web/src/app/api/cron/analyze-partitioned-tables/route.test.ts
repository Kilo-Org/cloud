import { NextRequest } from 'next/server';
import type * as AnalyzeModule from '@/lib/analyze-partitioned-tables';

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});
jest.mock('@/lib/analyze-partitioned-tables', () => {
  const actual = jest.requireActual<typeof AnalyzeModule>('@/lib/analyze-partitioned-tables');
  return { ...actual, analyzePartitionedTables: jest.fn(actual.analyzePartitionedTables) };
});
jest.mock('@/lib/cron-run-lock', () => ({
  withCronRunLock: jest.fn(async (_name: string, _ttlMs: number, run: () => Promise<unknown>) => ({
    locked: false,
    value: await run(),
  })),
}));
jest.mock('@kilocode/worker-utils/scheduled-job-observability', () => ({
  createScheduledJobRun: jest.fn(() => ({
    runId: 'run-id',
    startedAt: Date.now(),
    jobName: 'web.analyze_partitioned_tables',
  })),
  buildScheduledJobSuccessEvent: jest.fn((_run, fields) => ({ outcome: 'succeeded', ...fields })),
  buildScheduledJobFailureEvent: jest.fn((options, error) => ({
    outcome: 'failed',
    ...(error === undefined ? options.metadata : {}),
  })),
  emitScheduledJobEvent: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
const mockSentryLog = jest.fn();
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: jest.fn(() => mockSentryLog),
  logExceptInTest: jest.fn(),
  warnExceptInTest: jest.fn(),
}));

import { captureException } from '@sentry/nextjs';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import { analyzePartitionedTables } from '@/lib/analyze-partitioned-tables';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { GET, maxDuration } from './route';

const mockAnalyze = jest.mocked(analyzePartitionedTables);
const mockEmit = jest.mocked(emitScheduledJobEvent);
const mockLock = jest.mocked(withCronRunLock);

function request(headers: Record<string, string> = {}) {
  return new NextRequest('http://localhost:3000/api/cron/analyze-partitioned-tables', {
    headers,
  });
}

const authorized = { authorization: 'Bearer cron-secret' };

describe('GET /api/cron/analyze-partitioned-tables', () => {
  beforeEach(() => jest.clearAllMocks());

  test.each([undefined, 'Bearer wrong-secret'])('rejects unauthorized requests: %s', async auth => {
    const response = await GET(request(auth ? { authorization: auth } : {}));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(mockSentryLog).toHaveBeenCalled();
    expect(mockLock).not.toHaveBeenCalled();
    expect(mockAnalyze).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  test('analyzes every partitioned table within the budget, under a lock that outlives the function', async () => {
    const response = await GET(request(authorized));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.tables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: 'enkrypt_usage_v2', outcome: 'analyzed' }),
        expect.objectContaining({ table: 'webhook_events_v2' }),
      ])
    );

    const [name, ttlMs] = mockLock.mock.calls[0] ?? [];
    expect(name).toBe('analyze-partitioned-tables');
    expect(ttlMs).toBeGreaterThan(maxDuration * 1000);
    const [options] = mockAnalyze.mock.calls[0] ?? [];
    const startedAt = options?.runDate.getTime() ?? 0;
    expect(options?.db).toBe(db);
    expect(startedAt).toBeLessThanOrEqual(Date.now());
    // Statements must end before Vercel stops the function.
    expect(options?.deadline).toBeLessThan(startedAt + maxDuration * 1000);

    expect(mockEmit).toHaveBeenCalledWith({
      outcome: 'succeeded',
      analyzed_count: expect.any(Number),
      failed_count: 0,
      over_budget_count: 0,
      not_monthly_run_count: expect.any(Number),
      not_owner_count: 0,
    });
  });

  test('fails the run and reports each failed table', async () => {
    mockAnalyze.mockResolvedValueOnce({
      tables: [
        {
          table: 'usage_daily',
          partitionCount: 2,
          estimatedPages: 10,
          outcome: 'analyzed',
          durationMs: 5,
          statementTimeoutMs: 600_000,
        },
        {
          table: 'usage_hourly',
          partitionCount: 2,
          estimatedPages: 20,
          outcome: 'failed',
          durationMs: 600_000,
          statementTimeoutMs: 600_000,
          code: '57014',
          error: 'canceling statement due to statement timeout',
        },
        {
          table: 'webhook_events_v2',
          partitionCount: 3,
          estimatedPages: 30,
          outcome: 'skipped',
          reason: 'over_budget',
        },
        {
          table: 'exa_usage_log',
          partitionCount: 1,
          estimatedPages: 1,
          outcome: 'skipped',
          reason: 'not_owner',
        },
      ],
      durationMs: 600_010,
    });

    const response = await GET(request(authorized));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ success: false });
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'analyze-partitioned-tables', table: 'usage_hourly', code: '57014' },
    });
    expect(mockEmit).toHaveBeenCalledWith({
      outcome: 'failed',
      analyzed_count: 1,
      failed_count: 1,
      over_budget_count: 1,
      not_monthly_run_count: 0,
      not_owner_count: 1,
    });
  });

  test('skips a run while another holds the lock', async () => {
    mockLock.mockResolvedValueOnce({ locked: true });

    const response = await GET(request(authorized));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, skipped: 'locked' });
    expect(mockAnalyze).not.toHaveBeenCalled();
  });
});
