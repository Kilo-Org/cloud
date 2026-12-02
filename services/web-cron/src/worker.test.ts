import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WEB_CRON_EXECUTION_HEADER,
  WEB_CRON_MINUTE_MS,
  type MintResult,
} from '@kilocode/sts-contracts';
import worker, { scheduledJobs } from './worker';

const due = (iso: string) => scheduledJobs(Date.parse(iso)).map(({ job }) => job);

describe('the Web cron calendar', () => {
  it('runs Discord at its own nine-minute cadence without slipping to delivery time', () => {
    const scheduledAt = Date.parse('2026-01-02T00:09:00Z');
    expect(scheduledJobs(scheduledAt + 27_000)).toContainEqual({
      job: 'discord-gateway',
      scheduledAt,
    });
    expect(due('2026-01-02T00:10:00Z')).not.toContain('discord-gateway');
  });

  it('distinguishes the existing daily reset from first-of-month partition maintenance', () => {
    expect(due('2026-01-01T00:00:00Z')).toEqual(
      expect.arrayContaining(['oss-monthly-reset', 'usage-partition-maintenance'])
    );
    expect(due('2026-01-02T00:00:00Z')).toContain('oss-monthly-reset');
    expect(due('2026-01-02T00:00:00Z')).not.toContain('usage-partition-maintenance');
  });

  it('preserves the usage rollup offsets rather than rounding them to the quarter hour', () => {
    const minutes = Array.from({ length: 60 }, (_, minute) => minute).filter(minute =>
      scheduledJobs(Date.UTC(2026, 0, 2, 12, minute)).some(
        ({ job }) => job === 'usage-hourly-rollup'
      )
    );
    expect(minutes).toEqual([7, 22, 37, 52]);
  });
});

describe('Web cron delivery', () => {
  afterEach(() => vi.unstubAllGlobals());

  const context: ExecutionContext = {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
    props: {},
  };
  const env = {
    WEB_CRON_ENABLED: 'true',
    WEB_APP_ORIGIN: 'http://127.0.0.1:9',
    JOB_QUEUE: {} as Queue<never>,
    STS: {
      async mintTokens(): Promise<MintResult> {
        await Promise.resolve();
        return {
          status: 'ok',
          tokens: [
            {
              status: 'issued',
              audience: 'web',
              scope: 'web:cron.agent-briefing',
              token: 'signed-fixture',
              jti: 'fixture-jti',
              expiresAt: Math.floor(Date.now() / 1000) + 240,
            },
          ],
        };
      },
    },
  } satisfies Parameters<typeof worker.queue>[1];

  it.each([
    { execution: 'not-started', retry: true },
    { execution: 'failed', retry: false },
    { execution: 'ambiguous', retry: false },
    { execution: 'running', retry: false },
    { execution: null, retry: false },
    { execution: 'fetch-rejected', retry: true },
  ])('retries transport loss or certified pre-execution refusals ($execution)', async row => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    if (row.execution === 'fetch-rejected') {
      fetch.mockRejectedValue(new Error('fixture connection loss'));
    } else {
      fetch.mockResolvedValue(
        new Response(null, {
          status: 503,
          headers: row.execution === null ? {} : { [WEB_CRON_EXECUTION_HEADER]: row.execution },
        })
      );
    }
    vi.stubGlobal('fetch', fetch);
    const message = {
      id: 'fixture-job',
      timestamp: new Date(),
      attempts: 1,
      body: {
        job: 'agent-briefing',
        scheduledAt: Math.floor(Date.now() / WEB_CRON_MINUTE_MS) * WEB_CRON_MINUTE_MS,
      },
      ack: vi.fn(),
      retry: vi.fn(),
    };
    await worker.queue(
      {
        queue: 'fixture',
        messages: [message],
        metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
        ackAll: vi.fn(),
        retryAll: vi.fn(),
      },
      env,
      context
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(message.retry).toHaveBeenCalledTimes(row.retry ? 1 : 0);
    expect(message.ack).toHaveBeenCalledTimes(row.retry ? 0 : 1);
  });
});
