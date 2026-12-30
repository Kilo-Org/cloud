import { captureException } from '@sentry/nextjs';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { backfillEstimate } from '@/lib/usage-backfill-telemetry';
import { runUsageBackfill } from '@/lib/microdollar-usage-backfill';
import { RUN_BUDGET_MS } from '@/lib/usage-backfill-pacing';
import { GET, maxDuration } from './route';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/server-secret'),
  readServerSecret: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));

jest.mock('@/lib/cron-run-lock', () => ({ withCronRunLock: jest.fn() }));

jest.mock('@/lib/usage-backfill-telemetry', () => ({
  ...jest.requireActual('@/lib/usage-backfill-telemetry'),
  backfillEstimate: jest.fn(),
}));

jest.mock('@/lib/microdollar-usage-backfill', () => ({
  runUsageBackfill: jest.fn(),
}));

const SEARCH_SECRET = 'synthetic-cron-secret';
const validAuthorization = ['Bearer', SEARCH_SECRET].join(' ');

const request = (authorization?: string) =>
  new Request('http://127.0.0.1/api/cron/microdollar-usage-backfill', {
    headers: authorization === undefined ? {} : { authorization },
  });

const lastLoggedEvent = (spy: jest.SpyInstance) => {
  const call = spy.mock.calls.at(-1)?.[0];
  return typeof call === 'string' ? JSON.parse(call) : undefined;
};

function lockRunsCallback() {
  jest.mocked(withCronRunLock).mockImplementation(async (_, __, run) => ({
    locked: false,
    value: await run(),
  }));
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(readServerSecret).mockResolvedValue(SEARCH_SECRET);
  jest.mocked(backfillEstimate).mockResolvedValue({});
  lockRunsCallback();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('GET /api/cron/microdollar-usage-backfill', () => {
  it.each([undefined, 'Bearer wrong', SEARCH_SECRET])(
    'rejects unauthorized requests without acquiring the lock or running',
    async authorization => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      const response = await GET(request(authorization));

      expect(response.status).toBe(401);
      expect(withCronRunLock).not.toHaveBeenCalled();
      expect(runUsageBackfill).not.toHaveBeenCalled();
      expect(backfillEstimate).not.toHaveBeenCalled();
      expect(captureException).not.toHaveBeenCalled();
      expect(logSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    }
  );

  it('allows a bounded handoff and skips without starting work when the lock stays held', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.mocked(withCronRunLock).mockResolvedValue({ locked: true });

    const response = await GET(request(validAuthorization));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'locked' });
    expect(withCronRunLock).toHaveBeenCalledWith(
      'microdollar-usage-backfill',
      expect.any(Number),
      expect.any(Function),
      { waitMs: 40_000 }
    );
    const ttlMs = jest.mocked(withCronRunLock).mock.calls[0]?.[1];
    expect(ttlMs).toBeGreaterThan(maxDuration * 1000);
    expect(maxDuration * 1000 - 40_000 - RUN_BUDGET_MS).toBeGreaterThanOrEqual(20_000);
    expect(runUsageBackfill).not.toHaveBeenCalled();
    expect(backfillEstimate).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(lastLoggedEvent(logSpy)).toMatchObject({ event: 'summary', status: 'locked' });
  });

  it('reports acquisition time separately and honors a pause observed after the handoff', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const clock = jest.spyOn(Date, 'now').mockReturnValue(10_000);
    jest.mocked(withCronRunLock).mockImplementationOnce(async (_, __, run) => {
      expect(runUsageBackfill).not.toHaveBeenCalled();
      clock.mockReturnValue(43_000);
      return { locked: false, value: await run() };
    });
    jest.mocked(runUsageBackfill).mockImplementationOnce(async () => {
      clock.mockReturnValue(43_100);
      return { status: 'paused' };
    });
    const response = await GET(request(validAuthorization));
    expect(await response.json()).toEqual({ status: 'paused' });
    expect(lastLoggedEvent(logSpy)).toMatchObject({
      event: 'summary',
      status: 'paused',
      lockWaitMs: 33_000,
      durationMs: 33_100,
    });
  });

  it.each([
    { lockAcquiredAt: 43_000, expectedBudgetMs: RUN_BUDGET_MS - 33_000 },
    { lockAcquiredAt: 100_000, expectedBudgetMs: 0 },
    { lockAcquiredAt: 5_000, expectedBudgetMs: RUN_BUDGET_MS },
  ])(
    'passes the remaining $expectedBudgetMs ms budget after waiting until $lockAcquiredAt',
    async ({ lockAcquiredAt, expectedBudgetMs }) => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
      const clock = jest.spyOn(Date, 'now').mockReturnValue(10_000);
      jest.mocked(withCronRunLock).mockImplementationOnce(async (_, __, run) => {
        clock.mockReturnValue(lockAcquiredAt);
        return { locked: false, value: await run() };
      });
      jest.mocked(runUsageBackfill).mockResolvedValueOnce({ status: 'paused' });

      const response = await GET(request(validAuthorization));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'paused' });
      expect(runUsageBackfill).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expectedBudgetMs
      );
    }
  );

  it.each(['replication', 'replica_disabled', 'vacuum'] as const)(
    'logs %s waits without paging or estimating an ETA',
    async stop => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const summary = {
        status: 'unsafe',
        stop,
        batches: 1,
        scanned: 12,
        inserted: 12,
        metadataFallbacks: 0,
        cursorAt: '2026-12-23T00:00:12.000000+00:00',
        slowestBatchMs: 250,
      } satisfies Awaited<ReturnType<typeof runUsageBackfill>>;
      jest.mocked(runUsageBackfill).mockResolvedValue(summary);

      const response = await GET(request(validAuthorization));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(summary);
      expect(captureException).not.toHaveBeenCalled();
      expect(backfillEstimate).not.toHaveBeenCalled();
      expect(lastLoggedEvent(logSpy)).toMatchObject(summary);
    }
  );

  it('does not alert on a non-stop summary', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const summary = {
      status: 'complete',
      batches: 1,
      scanned: 4,
      inserted: 4,
      metadataFallbacks: 0,
      cursorAt: '2026-12-23T00:00:04.000000+00:00',
      slowestBatchMs: 120,
    } satisfies Awaited<ReturnType<typeof runUsageBackfill>>;
    jest.mocked(runUsageBackfill).mockResolvedValue(summary);

    const response = await GET(request(validAuthorization));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(summary);
    expect(captureException).not.toHaveBeenCalled();
    expect(backfillEstimate).not.toHaveBeenCalled();
  });

  it('estimates and merges ETA fields only for budget summaries with numeric scanned', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const clock = jest.spyOn(Date, 'now').mockReturnValue(10_000);
    jest.mocked(withCronRunLock).mockImplementationOnce(async (_, __, run) => {
      clock.mockReturnValue(43_000);
      return { locked: false, value: await run() };
    });
    const summary = {
      status: 'budget',
      batches: 2,
      scanned: 50,
      inserted: 40,
      metadataFallbacks: 0,
      cursorAt: '2026-12-23T00:00:10.000000+00:00',
      slowestBatchMs: 400,
    } satisfies Awaited<ReturnType<typeof runUsageBackfill>>;
    const estimate = {
      rowsPerSecond: 5,
      estimatedRemainingRows: 100,
      estimatedCompletionAt: '2026-12-23T00:00:20.000Z',
    } satisfies Awaited<ReturnType<typeof backfillEstimate>>;
    jest.mocked(runUsageBackfill).mockResolvedValue(summary);
    jest.mocked(backfillEstimate).mockResolvedValue(estimate);

    const response = await GET(request(validAuthorization));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(summary);
    expect(backfillEstimate).toHaveBeenCalledTimes(1);
    expect(backfillEstimate).toHaveBeenCalledWith(expect.anything(), expect.anything(), 50, 33_000);
    expect(lastLoggedEvent(logSpy)).toMatchObject({ ...summary, ...estimate });
    expect(captureException).not.toHaveBeenCalled();
  });

  it('does not estimate for non-budget statuses even when scanned is numeric', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const summary = {
      status: 'unsafe',
      stop: 'vacuum',
      batches: 1,
      scanned: 20,
      inserted: 20,
      metadataFallbacks: 0,
      cursorAt: '2026-12-23T00:00:20.000000+00:00',
      slowestBatchMs: 300,
    } satisfies Awaited<ReturnType<typeof runUsageBackfill>>;
    jest.mocked(runUsageBackfill).mockResolvedValue(summary);

    await GET(request(validAuthorization));

    expect(backfillEstimate).not.toHaveBeenCalled();
  });

  it('returns a redacted 500 and reports a fresh error with sqlstate tags on failure', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const sensitiveDetail = 'SELECT secret_column FROM microdollar_usage WHERE id = $1';
    const boundValue = 'sensitive-bound-value';
    const driverError = Object.assign(new Error(`${sensitiveDetail} ${boundValue}`), {
      code: '57014',
    });
    const failure = new Error(`Drizzle query failed: ${sensitiveDetail} ${boundValue}`, {
      cause: driverError,
    });
    jest.mocked(runUsageBackfill).mockRejectedValue(failure);

    const response = await GET(request(validAuthorization));

    expect(response.status).toBe(500);
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ status: 'failed' });
    expect(body).not.toContain('secret_column');
    expect(body).not.toContain(boundValue);

    expect(captureException).toHaveBeenCalledTimes(1);
    const [capturedError, options] = jest.mocked(captureException).mock.calls[0] ?? [];
    expect(capturedError).toBeInstanceOf(Error);
    expect(capturedError).not.toBe(failure);
    if (capturedError instanceof Error) {
      expect(capturedError.message).toBe('Usage v2 backfill failed');
    }
    expect(options).toEqual({
      tags: {
        source: 'microdollar_usage_backfill',
        phase: 'lock',
        sqlstate: '57014',
      },
    });
    expect(JSON.stringify(options)).not.toContain('secret_column');
    expect(JSON.stringify(options)).not.toContain(boundValue);

    const loggedError = JSON.stringify(errorSpy.mock.calls);
    expect(loggedError).not.toContain('secret_column');
    expect(loggedError).not.toContain(boundValue);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('tags failures without a Postgres error code as unknown sqlstate', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.mocked(runUsageBackfill).mockRejectedValue(new Error('sensitive failure detail'));

    const response = await GET(request(validAuthorization));

    expect(response.status).toBe(500);
    const [, options] = jest.mocked(captureException).mock.calls[0] ?? [];
    expect(options).toEqual({
      tags: {
        source: 'microdollar_usage_backfill',
        phase: 'lock',
        sqlstate: 'unknown',
      },
    });
  });
});
