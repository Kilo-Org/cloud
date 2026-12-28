import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as RunModule from './run';
import type * as PaidBenchmarkModule from './paid-benchmark';
import { reconcilePaidBenchmarkRequests, reconcilePaidUsageReceipts } from './paid-benchmark';

// The scheduled handler's paid tick needs a real D1 handle; these tests exercise router
// draining, so it runs over an empty in-memory database exactly as a quiet tick would.
vi.mock('./paid-benchmark', async importOriginal => {
  const actual = await importOriginal<typeof PaidBenchmarkModule>();
  return {
    ...actual,
    reconcilePaidBenchmarkRequests: vi.fn(async () => ({
      staged: 0,
      completed: [],
      failed: [],
      closed: [],
      receipts: { recorded: 0, pending: 0, mismatched: 0 },
    })),
    reconcilePaidUsageReceipts: vi.fn(async () => ({ recorded: 0, pending: 0, mismatched: 0 })),
  };
});

vi.mock('./system-optimal', () => ({
  fetchProductionAutoMetrics: vi.fn(),
  reevaluateSystemOptimalSettings: vi.fn(),
}));

vi.mock('./subscriptions', () => ({
  dailyReconcileSubscriptions: vi.fn(),
  continueDailyReconcile: vi.fn(),
}));
import { continueDailyReconcile, dailyReconcileSubscriptions } from './subscriptions';
import { fetchProductionAutoMetrics, reevaluateSystemOptimalSettings } from './system-optimal';

vi.mock('./run', async importOriginal => {
  const actual = await importOriginal<typeof RunModule>();
  return {
    ...actual,
    processDeadLetter: vi.fn(),
    processJob: vi.fn(),
    sweepStaleRunsAndDrain: vi.fn(),
    sweepStaleRuns: vi.fn(),
    dispatchScheduler: vi.fn(),
    syncPlatformRegistry: vi.fn(),
    drainQueues: vi.fn(),
    publishPlatformRoutingTable: vi.fn(),
  };
});

import {
  processDeadLetter,
  processJob,
  sweepStaleRunsAndDrain,
  sweepStaleRuns,
  dispatchScheduler,
  syncPlatformRegistry,
  drainQueues,
  publishPlatformRoutingTable,
  type BenchmarkJobMessage,
} from './run';
import { DeciderGraderRetryError } from './grading';
import worker from './index';

const send = vi.fn();
const env = { BENCH_QUEUE: { send } } as unknown as Env;
const executionCtx = {
  waitUntil: vi.fn(),
  passThroughOnException: vi.fn(),
  props: {},
} as unknown as ExecutionContext;

const dailyResult = {
  router: 'efficient' as const,
  day: '2026-11-20',
  platform: { status: 'ok' as const, attempts: 1 },
  owners: { status: 'ok' as const, reconciled: 1, pages: 1 },
};

function fakeBatch(queue: string, bodies: unknown[]) {
  const messages = bodies.map(body => ({
    id: 'm',
    timestamp: 0,
    body,
    ack: vi.fn(),
    retry: vi.fn(),
  }));
  return {
    batch: { queue, messages } as unknown as MessageBatch<BenchmarkJobMessage>,
    messages,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(processDeadLetter).mockResolvedValue(undefined);
  vi.mocked(processJob).mockResolvedValue(undefined);
  send.mockReset().mockResolvedValue(undefined);
  vi.mocked(dailyReconcileSubscriptions).mockResolvedValue(dailyResult);
  vi.mocked(continueDailyReconcile).mockResolvedValue(null);
  vi.mocked(fetchProductionAutoMetrics).mockResolvedValue(null);
  vi.mocked(reevaluateSystemOptimalSettings).mockResolvedValue(null);
  vi.mocked(sweepStaleRuns).mockResolvedValue([]);
  vi.mocked(sweepStaleRunsAndDrain).mockResolvedValue({ staleRunIds: [], drained: [] });
  vi.mocked(dispatchScheduler).mockResolvedValue(undefined);
});

describe('queue handler — DLQ branch', () => {
  it('acks dead-lettered messages after processDeadLetter succeeds', async () => {
    const { batch, messages } = fakeBatch('auto-routing-benchmark-dlq', [{ runId: 'r1' }]);

    await worker.queue(batch, env, executionCtx);

    expect(processDeadLetter).toHaveBeenCalledWith(env, { runId: 'r1' }, executionCtx);
    expect(messages[0].ack).toHaveBeenCalled();
  });

  it('retries failed scheduler reconciliation without acknowledging the dead letter', async () => {
    vi.mocked(processDeadLetter).mockRejectedValueOnce(new Error('D1 transient'));
    const { batch, messages } = fakeBatch('auto-routing-benchmark-dlq', [{ runId: 'r1' }]);
    await worker.queue(batch, env);
    expect(messages[0].ack).not.toHaveBeenCalled();
    expect(messages[0].retry).toHaveBeenCalledOnce();
  });
});

describe('queue handler — jobs branch', () => {
  it('acknowledges a token-owned claim after scheduler execution settles', async () => {
    const body = {
      runId: 'r1',
      kind: 'decider',
      model: 'm/x',
      claimId: 'chunk-1',
      claimToken: 'token-1',
    };
    const { batch, messages } = fakeBatch('auto-routing-benchmark-jobs', [body]);
    await worker.queue(batch, env, executionCtx);
    // The batch's own invocation context reaches the job, so a bundle revalidation a job read
    // starts is handed to this batch's `waitUntil`.
    expect(processJob).toHaveBeenCalledWith(env, body, executionCtx);
    expect(messages[0].ack).toHaveBeenCalledOnce();
    expect(messages[0].retry).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('acknowledges scheduler wakeups without applying queue-level capacity redelivery', async () => {
    const body = { runId: 'r1', kind: 'decider', model: 'm/x', schedulerWake: true };
    const { batch, messages } = fakeBatch('auto-routing-benchmark-jobs', [body]);
    await worker.queue(batch, env, executionCtx);
    expect(processJob).toHaveBeenCalledWith(env, body, executionCtx);
    expect(messages[0].ack).toHaveBeenCalledOnce();
    expect(messages[0].retry).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('retains queue-level capacity compatibility for uncaught infrastructure waits', async () => {
    const body = { runId: 'r1', kind: 'decider', model: 'm/x' };
    vi.mocked(processJob).mockRejectedValueOnce(
      new Error('container /warmup failed: HTTP 503 capacity')
    );
    const { batch, messages } = fakeBatch('auto-routing-benchmark-jobs', [body]);
    await worker.queue(batch, env);
    expect(send).toHaveBeenCalledWith(body, { delaySeconds: 30 });
    expect(messages[0].ack).toHaveBeenCalledOnce();
    expect(messages[0].retry).not.toHaveBeenCalled();
  });

  it('retries the original job if capacity redispatch fails', async () => {
    vi.mocked(processJob).mockRejectedValueOnce(
      new Error('container /run failed: HTTP 503 capacity')
    );
    send.mockRejectedValueOnce(new Error('Queue unavailable'));
    const { batch, messages } = fakeBatch('auto-routing-benchmark-jobs', [{ runId: 'r1' }]);
    await worker.queue(batch, env);
    expect(messages[0].ack).not.toHaveBeenCalled();
    expect(messages[0].retry).toHaveBeenCalledOnce();
  });

  it('warns instead of logging an error for expected retryable grading failures', async () => {
    vi.mocked(processJob).mockRejectedValueOnce(
      new DeciderGraderRetryError('This case is already being graded.')
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const body = { runId: 'r1', kind: 'decider', model: 'm/x' };
    const { batch, messages } = fakeBatch('auto-routing-benchmark-jobs', [body]);

    await worker.queue(batch, env);

    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.parse(String(warn.mock.calls[0][0]))).toMatchObject({
      event: 'benchmark_job_retry',
      runId: 'r1',
      errorType: 'DeciderGraderRetryError',
    });
    expect(error).not.toHaveBeenCalled();
    expect(messages[0].retry).toHaveBeenCalledOnce();
    expect(messages[0].ack).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    warn.mockRestore();
    error.mockRestore();
  });

  it('retries an infrastructure failure and processes the remaining jobs', async () => {
    vi.mocked(processJob).mockRejectedValueOnce(new Error('D1 transient'));
    const { batch, messages } = fakeBatch('auto-routing-benchmark-jobs', [
      { runId: 'r1' },
      { runId: 'r2' },
    ]);
    await worker.queue(batch, env);
    expect(messages[0].retry).toHaveBeenCalledOnce();
    expect(messages[0].ack).not.toHaveBeenCalled();
    expect(messages[1].ack).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('scheduled router queues', () => {
  it('drains both routers on frequent ticks', async () => {
    vi.mocked(sweepStaleRunsAndDrain).mockResolvedValue({ staleRunIds: [], drained: [] });
    await worker.scheduled({ cron: '*/5 * * * *' } as ScheduledController, env, executionCtx);
    expect(sweepStaleRuns).toHaveBeenCalledTimes(1);
    expect(sweepStaleRuns).toHaveBeenCalledWith(env, executionCtx);
    expect(sweepStaleRunsAndDrain).toHaveBeenCalledWith(env, 'efficient', executionCtx, {
      skipStaleSweep: true,
      skipSchedulerDispatch: true,
    });
    expect(sweepStaleRunsAndDrain).toHaveBeenCalledWith(env, 'frontier', executionCtx, {
      skipStaleSweep: true,
      skipSchedulerDispatch: true,
    });
    expect(dispatchScheduler).toHaveBeenCalledTimes(1);
    expect(dispatchScheduler).toHaveBeenCalledWith(env, executionCtx);
    expect(continueDailyReconcile).toHaveBeenCalledWith(env, 'efficient', { ctx: executionCtx });
    expect(continueDailyReconcile).toHaveBeenCalledWith(env, 'frontier', { ctx: executionCtx });
    expect(dailyReconcileSubscriptions).not.toHaveBeenCalled();
    expect(reconcilePaidUsageReceipts).not.toHaveBeenCalled();
  });

  it('reconciles, drains, and republishes both routers at the platform cadence', async () => {
    vi.mocked(sweepStaleRuns).mockResolvedValue([]);
    vi.mocked(syncPlatformRegistry).mockResolvedValue({ desiredEntries: 0 });
    vi.mocked(drainQueues).mockResolvedValue([]);
    vi.mocked(publishPlatformRoutingTable).mockResolvedValue(null);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await worker.scheduled({ cron: '0 5 * * *' } as ScheduledController, env, executionCtx);
    expect(sweepStaleRuns).toHaveBeenCalledTimes(1);
    expect(sweepStaleRuns).toHaveBeenCalledWith(env, executionCtx);
    expect(dailyReconcileSubscriptions).toHaveBeenCalledTimes(2);
    for (const router of ['efficient', 'frontier'] as const) {
      expect(syncPlatformRegistry).toHaveBeenCalledWith(env, fetch, router, executionCtx);
      expect(dailyReconcileSubscriptions).toHaveBeenCalledWith(env, router, { ctx: executionCtx });
      const dailyCall = vi.mocked(dailyReconcileSubscriptions).mock.invocationCallOrder[
        router === 'efficient' ? 0 : 1
      ];
      expect(dailyCall).toBeLessThan(
        vi.mocked(syncPlatformRegistry).mock.invocationCallOrder[router === 'efficient' ? 0 : 1]
      );
      expect(drainQueues).toHaveBeenCalledWith(env, 'both', undefined, router, {
        ctx: executionCtx,
      });
      expect(publishPlatformRoutingTable).toHaveBeenCalledWith(env, fetch, router);
    }
    const summaries = log.mock.calls
      .map(([message]) => JSON.parse(String(message)) as { event: string; router?: string })
      .filter(entry => entry.event === 'benchmark_daily_sync_summary');
    expect(summaries.map(entry => entry.router)).toEqual(['efficient', 'frontier']);
    log.mockRestore();
    expect(sweepStaleRunsAndDrain).not.toHaveBeenCalled();
  });

  it('keeps daily drain and publication running when subscription reconciliation fails', async () => {
    vi.mocked(sweepStaleRuns).mockResolvedValue([]);
    vi.mocked(syncPlatformRegistry).mockResolvedValue({ desiredEntries: 0 });
    vi.mocked(drainQueues).mockResolvedValue([]);
    vi.mocked(publishPlatformRoutingTable).mockResolvedValue(null);
    vi.mocked(dailyReconcileSubscriptions).mockRejectedValueOnce(new Error('catalog unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      worker.scheduled({ cron: '0 5 * * *' } as ScheduledController, env, executionCtx)
    ).rejects.toThrow('Benchmark scheduled routers failed');

    expect(syncPlatformRegistry).toHaveBeenCalledWith(env, fetch, 'efficient', executionCtx);
    expect(drainQueues).toHaveBeenCalledWith(env, 'both', undefined, 'efficient', {
      ctx: executionCtx,
    });
    expect(publishPlatformRoutingTable).toHaveBeenCalledWith(env, fetch, 'efficient');
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'benchmark_daily_step_failed',
        cron: '0 5 * * *',
        router: 'efficient',
        step: 'subscriptions',
        error: 'catalog unavailable',
      })
    );
    warn.mockRestore();
  });

  it('publishes and drains when the platform registry sync fails', async () => {
    vi.mocked(sweepStaleRuns).mockResolvedValue([]);
    vi.mocked(syncPlatformRegistry).mockRejectedValueOnce(new Error('D1 DB is overloaded'));
    vi.mocked(drainQueues).mockResolvedValue([]);
    vi.mocked(publishPlatformRoutingTable).mockResolvedValue({ version: 'registry-v1' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      worker.scheduled({ cron: '0 5 * * *' } as ScheduledController, env, executionCtx)
    ).rejects.toThrow('Benchmark scheduled routers failed');

    expect(drainQueues).toHaveBeenCalledWith(env, 'both', undefined, 'efficient', {
      ctx: executionCtx,
    });
    expect(publishPlatformRoutingTable).toHaveBeenCalledWith(env, fetch, 'efficient');
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'benchmark_daily_step_failed',
        cron: '0 5 * * *',
        router: 'efficient',
        step: 'registrySync',
        error: 'D1 DB is overloaded',
      })
    );
    warn.mockRestore();
  });

  it('never logs the SQL or bound values of a failed scheduled query', async () => {
    const failed = new Error(
      'Failed query: update benchmark_runs set status = ?\nparams: private-owner-id',
      { cause: new Error('D1_ERROR: UNIQUE constraint failed: benchmark_runs.id') }
    );
    vi.mocked(reconcilePaidBenchmarkRequests).mockRejectedValueOnce(failed);
    vi.mocked(sweepStaleRuns).mockRejectedValueOnce(failed);
    vi.mocked(sweepStaleRunsAndDrain).mockRejectedValueOnce(failed);
    vi.mocked(dispatchScheduler).mockRejectedValueOnce(failed);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(
        worker.scheduled({ cron: '* * * * *' } as ScheduledController, env, executionCtx)
      ).rejects.toThrow('Benchmark scheduled routers failed');
      const entries = error.mock.calls.map(
        ([line]) => JSON.parse(String(line)) as { event: string; error: string }
      );
      expect(entries.map(entry => entry.event)).toEqual([
        'benchmark_paid_tick_failed',
        'benchmark_scheduled_sweep_failed',
        'benchmark_scheduled_router_failed',
        'benchmark_scheduled_dispatch_failed',
      ]);
      for (const entry of entries) expect(entry.error).toBe('Database query failed (D1_ERROR)');
    } finally {
      error.mockRestore();
      log.mockRestore();
    }
  });

  it('reports an unfinished alias sync on the frequent tick', async () => {
    vi.mocked(sweepStaleRunsAndDrain).mockResolvedValue({ staleRunIds: [], drained: [] });
    vi.mocked(continueDailyReconcile).mockResolvedValue({
      ...dailyResult,
      platform: { status: 'pending', attempts: 2, error: 'Model resolution is unavailable.' },
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await worker.scheduled({ cron: '* * * * *' } as ScheduledController, env, executionCtx);
    const tick = log.mock.calls
      .map(([message]) => JSON.parse(String(message)) as Record<string, unknown>)
      .find(entry => entry.event === 'benchmark_queue_drain_tick_completed');
    expect(tick?.dailyAliasSync).toEqual({
      platform: { status: 'pending', attempts: 2, error: 'Model resolution is unavailable.' },
      owners: dailyResult.owners,
    });
    log.mockRestore();
  });

  it('still drains frontier when the efficient drain fails and reports the failure', async () => {
    vi.mocked(sweepStaleRunsAndDrain)
      .mockRejectedValueOnce(new Error('efficient queue failed'))
      .mockResolvedValueOnce({ staleRunIds: [], drained: [] });
    await expect(
      worker.scheduled({ cron: '*/5 * * * *' } as ScheduledController, env, executionCtx)
    ).rejects.toThrow('Benchmark scheduled routers failed');
    expect(sweepStaleRunsAndDrain).toHaveBeenCalledWith(env, 'frontier', executionCtx, {
      skipStaleSweep: true,
      skipSchedulerDispatch: true,
    });
    expect(dispatchScheduler).toHaveBeenCalledTimes(1);
  });
});
