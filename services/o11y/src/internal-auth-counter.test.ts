import type { BundleResult } from '@kilocode/sts-contracts';
import { INTERNAL_AUTH_METHODS } from '@kilocode/worker-utils/internal-auth-observation';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { summarizeInternalAuthCounter, type InternalAuthCounterEnv } from './internal-auth-counter';

/** Served by the fake broker, so a test can prove the request carries the token the reader read. */
const TOKEN = 'test-ae-token';

/** The real reader over a fake STS bundle: one binding per env, since it caches one per binding. */
const env: InternalAuthCounterEnv = {
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
  O11Y_CF_ACCOUNT_ID: 'account',
  STS: {
    async getBundle(): Promise<BundleResult> {
      return {
        status: 'ok',
        workload: 'o11y',
        environment: 'production',
        etag: '"0123456789abcdef"',
        stale: false,
        fetchedAt: '2026-11-25T00:00:00.000Z',
        secrets: { CF_ANALYTICS_ENGINE_TOKEN: { value: TOKEN, version: 1 } },
        missing: [],
      };
    },
  },
};

const WINDOW = 1795769220;
/** Three minutes after the window: the cron's scheduled time for the run that reads it. */
const SCHEDULED_MS = (WINDOW + 180) * 1000;
const MINUTE = WINDOW + 60;

function lines(log: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return log.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
}

function stubQuery(rows: unknown[]) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ data: rows })
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('summarizeInternalAuthCounter', () => {
  it('writes one kilo_internal_auth line per valid row and pins the closed window', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetchMock = stubQuery([
      {
        receiver: 'usage-ingest',
        route: 'usage_publish',
        auth: 'legacy_shared_secret',
        caller: 'unknown',
        accepted: 12,
        minute: MINUTE,
      },
      {
        receiver: 'notifications',
        route: 'dispatch',
        auth: 'sts',
        caller: 'web',
        accepted: '3',
        minute: MINUTE,
      },
      // A zero row writes nothing.
      {
        receiver: 'notifications',
        route: 'glanceable_refresh',
        auth: 'legacy_shared_secret',
        caller: 'unknown',
        accepted: 0,
        minute: MINUTE,
      },
      // An unknown receiver, an unknown auth method and a bad route are refused.
      {
        receiver: 'o11y',
        route: 'api_metrics_write',
        auth: 'legacy_shared_secret',
        caller: 'unknown',
        accepted: 5,
        minute: MINUTE,
      },
      {
        receiver: 'notifications',
        route: 'dispatch',
        auth: 'something_else',
        caller: 'unknown',
        accepted: 5,
        minute: MINUTE,
      },
      {
        receiver: 'notifications',
        route: 'Dispatch!',
        auth: 'sts',
        caller: 'unknown',
        accepted: 5,
        minute: MINUTE,
      },
      { receiver: 'notifications' },
    ]);

    await summarizeInternalAuthCounter(env, undefined, SCHEDULED_MS);

    const sql = String((fetchMock.mock.calls[0]?.[1] as { body?: string } | undefined)?.body);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
    expect(sql).toContain('FROM kilo_internal_auth');
    expect(sql).toContain('SUM(_sample_interval * double1) AS accepted');
    expect(sql).toContain('blob1 AS receiver');
    expect(sql).toContain('blob2 AS route');
    expect(sql).toContain('blob3 AS auth');
    expect(sql).toContain('blob4 AS caller');
    expect(sql).toContain(`toDateTime(${WINDOW})`);
    expect(sql).toContain(`toDateTime(${WINDOW + 60})`);
    expect(sql).toContain('toUInt32(index1)');
    expect(sql).toContain('GROUP BY receiver, route, auth, caller, minute');

    expect(lines(log)).toEqual([
      {
        event: 'kilo_internal_auth',
        v: 1,
        source: 'analytics_engine',
        receiver: 'usage-ingest',
        route: 'usage_publish',
        auth: 'legacy_shared_secret',
        caller: 'unknown',
        count: 12,
        minute: MINUTE,
        window: WINDOW,
      },
      {
        event: 'kilo_internal_auth',
        v: 1,
        source: 'analytics_engine',
        receiver: 'notifications',
        route: 'dispatch',
        auth: 'sts',
        caller: 'web',
        count: 3,
        minute: MINUTE,
        window: WINDOW,
      },
      { event: 'o11y_internal_auth_summary_failed', reason: 'row' },
      { event: 'o11y_internal_auth_summary_failed', reason: 'row' },
      { event: 'o11y_internal_auth_summary_failed', reason: 'row' },
      { event: 'o11y_internal_auth_summary_failed', reason: 'row' },
    ]);
  });

  it('accepts every shared auth method and rejects an unlisted one', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    stubQuery([
      ...INTERNAL_AUTH_METHODS.map(auth => ({
        receiver: 'usage-ingest',
        route: 'usage_publish',
        auth,
        caller: 'unknown',
        accepted: 1,
        minute: MINUTE,
      })),
      {
        receiver: 'usage-ingest',
        route: 'usage_publish',
        auth: 'not_a_method',
        caller: 'unknown',
        accepted: 1,
        minute: MINUTE,
      },
    ]);

    await summarizeInternalAuthCounter(env, undefined, SCHEDULED_MS);

    expect(lines(log).map(line => line.auth)).toEqual([...INTERNAL_AUTH_METHODS, undefined]);
    expect(lines(log).at(-1)).toEqual({
      event: 'o11y_internal_auth_summary_failed',
      reason: 'row',
    });
  });

  it('reports a refused query and writes no counter lines', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('denied', { status: 403 }))
    );

    await summarizeInternalAuthCounter(env, undefined, SCHEDULED_MS);

    expect(lines(log)).toEqual([
      { event: 'o11y_internal_auth_summary_failed', reason: 'query', status: 403 },
    ]);
  });

  it('reports a transport failure without throwing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down');
      })
    );

    await expect(
      summarizeInternalAuthCounter(env, undefined, SCHEDULED_MS)
    ).resolves.toBeUndefined();
    expect(lines(log)).toEqual([{ event: 'o11y_internal_auth_summary_failed', reason: 'fetch' }]);
  });
});
