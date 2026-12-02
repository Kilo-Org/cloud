import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WEB_CRON_EXECUTION_HEADER,
  WEB_CRON_MINUTE_MS,
  type MintRequest,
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

  it('reconciles a missed monthly slot after the normal window, hourly, within the lookback', () => {
    const slot = Date.parse('2026-01-01T00:00:00Z');
    const missed = (iso: string) =>
      scheduledJobs(Date.parse(iso)).filter(
        entry => entry.job === 'usage-partition-maintenance' && entry.scheduledAt === slot
      );
    expect(missed('2026-01-01T00:05:00Z')).toEqual([]);
    expect(missed('2026-01-01T00:10:00Z')).toHaveLength(1);
    expect(missed('2026-01-01T00:11:00Z')).toEqual([]);
    expect(missed('2026-01-01T01:10:00Z')).toHaveLength(1);
    expect(missed('2026-01-02T23:10:00Z')).toHaveLength(1);
    expect(missed('2026-01-03T00:10:00Z')).toEqual([]);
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
      async mintTokens(request: MintRequest): Promise<MintResult> {
        await Promise.resolve();
        return {
          status: 'ok',
          tokens: request.tokens.map(entry => ({
            status: 'issued' as const,
            audience: entry.audience,
            scope: entry.scope,
            token: 'signed-fixture',
            jti: 'fixture-jti',
            expiresAt: Math.floor(Date.now() / 1000) + 240,
          })),
        };
      },
    },
  } satisfies Parameters<typeof worker.queue>[1];

  async function deliver(body: { job: string; scheduledAt: number }) {
    const message = {
      id: 'fixture-job',
      timestamp: new Date(),
      attempts: 1,
      body,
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
    return message;
  }

  const currentMinute = () => Math.floor(Date.now() / WEB_CRON_MINUTE_MS) * WEB_CRON_MINUTE_MS;

  it.each([
    { execution: 'not-started', status: 503, retry: true },
    { execution: 'failed', status: 503, retry: false },
    { execution: 'ambiguous', status: 503, retry: false },
    { execution: 'running', status: 503, retry: false },
    { execution: null, status: 502, retry: true },
    { execution: null, status: 503, retry: true },
    { execution: null, status: 400, retry: false },
    { execution: 'fetch-rejected', status: 503, retry: true },
  ])(
    'retries transport loss, unclassified transient failures and certified pre-execution refusals ($execution/$status)',
    async row => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      if (row.execution === 'fetch-rejected') {
        fetch.mockRejectedValue(new Error('fixture connection loss'));
      } else {
        fetch.mockResolvedValue(
          new Response(null, {
            status: row.status,
            headers: row.execution === null ? {} : { [WEB_CRON_EXECUTION_HEADER]: row.execution },
          })
        );
      }
      vi.stubGlobal('fetch', fetch);
      const message = await deliver({ job: 'agent-briefing', scheduledAt: currentMinute() });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(message.retry).toHaveBeenCalledTimes(row.retry ? 1 : 0);
      expect(message.ack).toHaveBeenCalledTimes(row.retry ? 0 : 1);
    }
  );

  it('drops an expired high-frequency slot without delivering it', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal('fetch', fetch);
    const message = await deliver({
      job: 'agent-briefing',
      scheduledAt: currentMinute() - 11 * WEB_CRON_MINUTE_MS,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledTimes(1);
  });

  it('still delivers a late monthly slot past the normal expiry window', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(null, {
        status: 204,
        headers: { [WEB_CRON_EXECUTION_HEADER]: 'completed' },
      })
    );
    vi.stubGlobal('fetch', fetch);
    const now = new Date();
    const message = await deliver({
      job: 'usage-partition-maintenance',
      scheduledAt: Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });
});
