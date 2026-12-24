import { afterEach, beforeEach, expect, test } from '@jest/globals';
import {
  USAGE_QUEUE_DEPTH_PATH,
  USAGE_WRITER_COUNTS_PATH,
  UsageWriterObservationSchema,
} from '@kilocode/app-shared/observability';
import { fetchO11yJson, O11yRequestError } from '@/lib/o11y-client';
import type * as O11yClient from '@/lib/o11y-client';
import { ingestSafety } from '@/lib/usage-backfill-ingest';
import { createBackfillTelemetry } from '@/lib/usage-backfill-telemetry';

jest.mock('@/lib/o11y-client', () => ({
  ...jest.requireActual<typeof O11yClient>('@/lib/o11y-client'),
  fetchO11yJson: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getDeferredRedisClient: async () => mockRedis,
}));

let stored: string | null;
let expiresAt: number;
const mockRedis = {
  set: jest.fn(async (_key: string, token: string, { ex }: { ex: number }) => {
    const previous = Date.now() < expiresAt ? stored : null;
    stored = token;
    expiresAt = Date.now() + ex * 1000;
    return previous;
  }),
  eval: jest.fn(
    async (_script: string, _keys: string[], [expected, next, ttlMs]: [string, string, number]) => {
      if (expected !== (stored ?? '')) return 0;
      stored = next;
      expiresAt = Date.now() + ttlMs;
      return 1;
    }
  ),
};
const start = Date.UTC(2026, 1, 1);
const healthy = { recentSuccesses: 1, estimatedSuccesses: 990, rejected: 0, failed: 0 };
const atLimit = { ...healthy, rejected: 10 };
const belowLimit = { ...atLimit, estimatedSuccesses: 991 };
const telemetry = createBackfillTelemetry();
const events = jest.fn();
const query = jest.mocked(fetchO11yJson);

async function probe(seconds: number, backlog = 0, writer = healthy, skew = 0, budget = 50_000) {
  const now = start + seconds * 1000;
  jest.spyOn(Date, 'now').mockReturnValue(now);
  query.mockImplementation(async ({ path }) => {
    if (path === USAGE_QUEUE_DEPTH_PATH) return { observedAtMs: now + skew, backlog };
    if (path === USAGE_WRITER_COUNTS_PATH) return { observedAtMs: now, writer };
    throw new Error('Unexpected observation');
  });
  return (await ingestSafety({ ...telemetry, log: events }, now + budget)).stop;
}

beforeEach(async () => {
  stored = null;
  expiresAt = 0;
  expect(await probe(0)).toBe('ingest_recovering');
  expect(await probe(60)).toBeNull();
  expect(await probe(120)).toBeNull();
  jest.clearAllMocks();
});
afterEach(() => {
  jest.restoreAllMocks();
});

test('checks depth at each probe but queries the writer once per minute and never for a critical queue', async () => {
  expect(await probe(180, 9_999)).toBeNull();
  expect(await probe(200, 0)).toBeNull();
  expect(await probe(220, 10_000)).toBe('queue_backlog_critical');
  expect(await probe(230)).toBe('queue_backlog_critical');
  expect(await probe(240, 10_000)).toBe('queue_backlog_critical');
  expect(
    query.mock.calls.filter(([request]) => request.path === USAGE_QUEUE_DEPTH_PATH)
  ).toHaveLength(5);
  expect(
    query.mock.calls.filter(([request]) => request.path === USAGE_WRITER_COUNTS_PATH)
  ).toHaveLength(1);
});

test.each([
  [atLimit, 'writer_overloaded'],
  [{ ...healthy, estimatedSuccesses: 1, rejected: 1 }, 'writer_overloaded'],
  [{ ...healthy, failed: 1 }, 'writer_persistence_errors'],
] as const)('requires adjacent pressure minutes, not repeated probes: %o', async (bad, reason) => {
  expect(await probe(180, 0, bad)).toBeNull();
  expect(await probe(220, 0, bad)).toBeNull();
  expect(await probe(240, 0, belowLimit)).toBeNull();
  expect(await probe(300, 0, bad)).toBeNull();
  expect(await probe(406, 0, bad)).toBe(reason);
});

test('counts failures in the denominator and tracks both pressure streaks independently', async () => {
  const failed = { ...atLimit, failed: 1 }; // 10 / 1001
  expect(await probe(180, 0, atLimit)).toBeNull();
  expect(await probe(240, 0, failed)).toBeNull();
  expect(await probe(300, 0, atLimit)).toBeNull();
  expect(await probe(360, 0, { ...failed, estimatedSuccesses: 989 })).toBe('writer_overloaded');
  expect(await probe(420, 0, failed)).toBe('writer_persistence_errors');
});

test('sub-threshold rejections allow recovery on the second distinct healthy bucket', async () => {
  expect(await probe(180, 10_000)).toBe('queue_backlog_critical');
  expect(await probe(239, 4_999, belowLimit)).toBe('queue_backlog_critical');
  expect(await probe(290, 4_999, belowLimit)).toBe('ingest_recovering');
  expect(await probe(299, 0, belowLimit)).toBe('ingest_recovering');
  expect(await probe(300, 0, belowLimit)).toBeNull();
  expect(await probe(360, 0, belowLimit)).toBeNull();
});

test('depth, pressure and gaps break recovery, but jitter between adjacent minutes does not', async () => {
  expect(await probe(180, 10_000)).toBe('queue_backlog_critical');
  expect(await probe(240, 4_999)).toBe('ingest_recovering');
  expect(await probe(260, 5_000)).toBe('ingest_recovering');
  expect(await probe(300, 0, atLimit)).toBe('ingest_recovering');
  expect(await probe(360)).toBe('ingest_recovering');
  expect(await probe(420, 0, { ...healthy, failed: 1 })).toBe('ingest_recovering');
  expect(await probe(480)).toBe('ingest_recovering');
  expect(await probe(605)).toBe('ingest_recovering');
  expect(await probe(659)).toBe('ingest_recovering');
  expect(await probe(699)).toBeNull();
  expect(events).toHaveBeenLastCalledWith(
    'ingest',
    expect.objectContaining({ recovered: true, stop: null })
  );
});

test.each([210, 226, 239.999])(
  'fresh evidence at %ss continues the pass from 120s',
  async seconds => {
    expect(await probe(seconds)).toBeNull();
    expect(events).toHaveBeenLastCalledWith(
      'ingest',
      expect.objectContaining({ observedAtMs: start + seconds * 1000, recovered: false })
    );
  }
);

test('history survives observation lag without extending the live deadline', async () => {
  const observedAtMs = start + 239_999;
  query
    .mockResolvedValueOnce({ observedAtMs, backlog: 0 })
    .mockResolvedValueOnce({ observedAtMs, writer: healthy });
  const now = observedAtMs + 89_999;
  jest.spyOn(Date, 'now').mockReturnValue(now);
  expect(await ingestSafety(telemetry, now + 50_000)).toEqual({ stop: null, expiresAt: now + 1 });
});

test('skipping a UTC minute restarts recovery even less than 90 seconds apart', async () => {
  expect(await probe(239.999)).toBeNull();
  expect(await probe(300)).toBe('ingest_recovering');
  expect(await probe(359)).toBe('ingest_recovering');
  expect(await probe(360)).toBeNull();
});

test('a later queue sample from the same bucket cannot extend the writer pass', async () => {
  expect(await probe(209, 0, healthy, -40_000)).toBeNull();
  expect(await probe(210, 0, healthy, -40_000)).toBe('ingest_stale');
  expect(query).toHaveBeenCalledTimes(2);
  expect(await probe(211)).toBe('ingest_recovering');
  expect(await probe(240)).toBeNull();
});

test('expiry during the Redis save stops copying and resets recovery', async () => {
  mockRedis.eval.mockImplementationOnce(async (_script, _keys, [, next]) => {
    stored = next;
    jest.spyOn(Date, 'now').mockReturnValue(start + 210_000);
    return 1;
  });
  expect(await probe(209, 0, healthy, -40_000)).toBe('ingest_stale');
  expect(await probe(211)).toBe('ingest_recovering');
  expect(await probe(240)).toBeNull();
});

test('an expiry correction cannot overwrite a concurrent probe', async () => {
  mockRedis.eval.mockImplementationOnce(async () => {
    jest.spyOn(Date, 'now').mockReturnValue(start + 210_000);
    stored = 'probing:newer';
    return 1;
  });
  expect(await probe(209, 0, healthy, -40_000)).toBe('ingest_unavailable');
  expect(stored).toBe('probing:newer');
});

test('retries transient reads in place without resetting a pass or exposing raw errors', async () => {
  query.mockRejectedValueOnce(new O11yRequestError('sensitive', 503));
  expect(await probe(180)).toBeNull();
  expect(events).toHaveBeenCalledWith(
    'ingest_monitor_error',
    expect.objectContaining({ source: 'queue', retry: true, status: 503 })
  );
  query
    .mockResolvedValueOnce({ observedAtMs: start + 240_000, backlog: 0 })
    .mockRejectedValueOnce(new O11yRequestError('sensitive', 504));
  expect(await probe(240)).toBeNull();
  expect(query).toHaveBeenCalledTimes(6);
  expect(JSON.stringify(events.mock.calls)).not.toContain('sensitive');
});

test('bounds sustained monitoring failures and requires fresh recovery evidence', async () => {
  const unavailable = new O11yRequestError('unavailable', 503);
  query.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
  expect(await probe(180)).toBe('queue_unavailable');
  query
    .mockResolvedValueOnce({ observedAtMs: start + 240_000, backlog: 0 })
    .mockRejectedValueOnce(unavailable)
    .mockRejectedValueOnce(unavailable);
  expect(await probe(240)).toBe('writer_unavailable');
  expect(query).toHaveBeenCalledTimes(5);
  expect(events).toHaveBeenCalledWith(
    'ingest_monitor_error',
    expect.objectContaining({ source: 'writer', attempt: 2, retry: false })
  );
  expect(await probe(300)).toBe('ingest_recovering');
  expect(await probe(360)).toBeNull();
});

test('leaves the saved pass intact when the run cannot fit a full probe', async () => {
  const pass = stored;
  expect(await probe(169, 0, healthy, 0, 400)).toBe('budget');
  expect(mockRedis.set).not.toHaveBeenCalled();
  expect(query).not.toHaveBeenCalled();
  expect(stored).toBe(pass);
  expect(await probe(180)).toBeNull();
});

test('does not retry a permanent error, exhausted probe budget, or valid zero traffic', async () => {
  query.mockRejectedValueOnce(new O11yRequestError('forbidden', 403));
  expect(await probe(180)).toBe('queue_unavailable');
  query.mockImplementationOnce(async () => {
    jest.spyOn(Date, 'now').mockReturnValue(start + 247_900);
    throw new O11yRequestError('unavailable', 503);
  });
  expect(await probe(240)).toBe('queue_unavailable');
  expect(await probe(300, 0, { ...healthy, estimatedSuccesses: 0, recentSuccesses: 0 })).toBe(
    'writer_no_recent_success'
  );
  expect(query).toHaveBeenCalledTimes(4);
});

test('missing, future, stale and mismatched probes cannot build a healthy streak', async () => {
  expect(await probe(240, 0, healthy, -90_000)).toBe('ingest_stale');
  expect(await probe(300, 0, healthy, 1)).toBe('ingest_stale');
  expect(await probe(360, 10_000, healthy, 1)).toBe('queue_backlog_critical');
  expect(await probe(420, 0, { ...healthy, recentSuccesses: 0 })).toBe('writer_no_recent_success');
  query
    .mockResolvedValueOnce({ observedAtMs: start + 480_000, backlog: 0 })
    .mockResolvedValueOnce({ observedAtMs: start + 479_999, writer: healthy });
  expect(await probe(480)).toBe('ingest_stale');
  expect(await probe(540)).toBe('ingest_recovering');
});

test('a slow writer retry cannot authorize copying if current evidence ages out', async () => {
  const observedAtMs = start + 180_000;
  query
    .mockResolvedValueOnce({ observedAtMs, backlog: 0 })
    .mockRejectedValueOnce(new O11yRequestError('unavailable', 503))
    .mockImplementationOnce(async () => {
      jest.spyOn(Date, 'now').mockReturnValue(observedAtMs + 90_000);
      return { observedAtMs, writer: healthy };
    });
  expect(await probe(269)).toBe('ingest_stale');
  expect(await probe(271)).toBe('ingest_recovering');
  expect(await probe(300)).toBeNull();
});

test('a retry that crosses a minute boundary cannot combine different writer and queue windows', async () => {
  query
    .mockResolvedValueOnce({ observedAtMs: start + 239_999, backlog: 0 })
    .mockRejectedValueOnce(new O11yRequestError('unavailable', 502));
  expect(await probe(240)).toBe('ingest_stale');
  expect(await probe(250)).toBe('ingest_recovering');
});

test('old worker responses and old Redis passes without a denominator cannot grant a pass', async () => {
  const writer = { recentSuccesses: 1, rejected: 0, failed: 0 };
  expect(UsageWriterObservationSchema.safeParse({ observedAtMs: start, writer }).success).toBe(
    false
  );
  stored = JSON.stringify({
    observedAtMs: start + 120_000,
    backlog: 0,
    writer,
    hold: null,
    healthySinceMs: start,
  });
  expect(await probe(180)).toBe('ingest_recovering');
});

test.each([
  'not-json',
  '{}',
  JSON.stringify({
    observedAtMs: start + 180_000,
    backlog: 0,
    writer: null,
    hold: null,
    healthySinceMs: start,
  }),
])('replaces invalid state (%s) only after restarting recovery', async raw => {
  stored = raw;
  expect(await probe(180)).toBe('ingest_recovering');
  expect(await probe(240)).toBeNull();
});

test('a failed save cannot leave the previous pass available for the next run', async () => {
  mockRedis.eval.mockRejectedValueOnce(new Error('timeout'));
  expect(await probe(180, 10_000)).toBe('ingest_unavailable');
  expect(events).toHaveBeenLastCalledWith(
    'ingest',
    expect.objectContaining({ hold: 'queue_backlog_critical' })
  );
  expect(await probe(240, 9_000)).toBe('ingest_recovering');
});

test('a concurrent hold wins over a late healthy probe; Redis errors and expiry fail closed', async () => {
  expect(await probe(180, 10_000)).toBe('queue_backlog_critical');
  const hold = stored;
  stored = null;
  mockRedis.eval.mockImplementationOnce(async () => {
    stored = hold;
    return 0;
  });
  expect(await probe(181)).toBe('ingest_unavailable');
  expect(stored).toBe(hold);
  mockRedis.set.mockRejectedValueOnce(new Error('timeout'));
  expect(await probe(240)).toBe('ingest_unavailable');
  stored = null;
  expect(await probe(300)).toBe('ingest_recovering');
});
