import { afterEach, beforeEach, expect, test } from '@jest/globals';
import {
  USAGE_QUEUE_DEPTH_PATH,
  USAGE_WRITER_COUNTS_PATH,
} from '@kilocode/app-shared/observability';
import { fetchO11yJson } from '@/lib/o11y-client';
import { ingestSafety } from '@/lib/usage-backfill-ingest';
import { createBackfillTelemetry } from '@/lib/usage-backfill-telemetry';

jest.mock('@/lib/o11y-client', () => ({ fetchO11yJson: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getDeferredRedisClient: async () => mockRedis,
}));

let stored: string | null;
const mockRedis = {
  set: jest.fn(async (_key: string, token: string) => {
    const previous = stored;
    stored = token;
    return previous;
  }),
  eval: jest.fn(async (_script: string, _keys: string[], [expected, next]: string[]) => {
    if (expected !== (stored ?? '')) return 0;
    stored = next;
    return 1;
  }),
};
const start = Date.UTC(2026, 1, 1);
const healthy = { recentSuccesses: 1, rejected: 0, failed: 0 };
const telemetry = createBackfillTelemetry();
const events = jest.fn();
const query = jest.mocked(fetchO11yJson);

async function probe(seconds: number, backlog = 0, writer = healthy, skew = 0) {
  const now = start + seconds * 1000;
  jest.spyOn(Date, 'now').mockReturnValue(now);
  query.mockImplementation(async ({ path }) => {
    if (path === USAGE_QUEUE_DEPTH_PATH) return { observedAtMs: now + skew, backlog };
    if (path === USAGE_WRITER_COUNTS_PATH) return { observedAtMs: now, writer };
    throw new Error('Unexpected observation');
  });
  return (await ingestSafety({ ...telemetry, log: events })).stop;
}

beforeEach(async () => {
  stored = null;
  expect(await probe(0)).toBe('ingest_recovering');
  expect(await probe(60)).toBe('ingest_recovering');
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
  [{ ...healthy, rejected: 10 }, 'writer_overloaded'],
  [{ ...healthy, failed: 1 }, 'writer_persistence_errors'],
] as const)('requires adjacent pressure minutes, not repeated probes: %o', async (bad, reason) => {
  expect(await probe(180, 0, bad)).toBeNull();
  expect(await probe(220, 0, bad)).toBeNull();
  expect(await probe(240, 0, { ...healthy, rejected: 9 })).toBeNull();
  expect(await probe(300, 0, bad)).toBeNull();
  expect(await probe(360, 0, bad)).toBe(reason);
});

test('needs two elapsed healthy minutes below 5k; retries, gaps, and jitter cannot advance recovery', async () => {
  expect(await probe(180, 10_000)).toBe('queue_backlog_critical');
  expect(await probe(240, 4_999)).toBe('ingest_recovering');
  expect(await probe(300)).toBe('ingest_recovering');
  expect(await probe(320, 5_000)).toBe('ingest_recovering');
  expect(await probe(360)).toBe('ingest_recovering');
  expect(await probe(420, 0, { ...healthy, failed: 1 })).toBe('ingest_recovering');
  expect(await probe(480)).toBe('ingest_recovering');
  expect(await probe(605)).toBe('ingest_recovering');
  expect(await probe(660)).toBe('ingest_recovering');
  expect(await probe(720)).toBe('ingest_recovering');
  expect(await probe(725)).toBe('ingest_recovering');
  expect(await probe(780)).toBeNull();
  expect(events).toHaveBeenLastCalledWith(
    'ingest',
    expect.objectContaining({ recovered: true, stop: null })
  );
});

test('missing, future, stale and failed probes stop copying and cannot build a healthy streak', async () => {
  query.mockRejectedValueOnce(new Error('queue unavailable'));
  expect(await probe(180)).toBe('queue_unavailable');
  expect(await probe(240, 0, healthy, -90_000)).toBe('ingest_stale');
  expect(await probe(300, 0, healthy, 1)).toBe('ingest_stale');
  expect(await probe(360, 10_000, healthy, 1)).toBe('queue_backlog_critical');
  expect(await probe(420, 0, { ...healthy, recentSuccesses: 0 })).toBe('writer_unavailable');
  query
    .mockResolvedValueOnce({ observedAtMs: start + 480_000, backlog: 0 })
    .mockRejectedValueOnce(new Error('writer unavailable'));
  expect(await probe(480)).toBe('writer_unavailable');
  expect(await probe(540)).toBe('ingest_recovering');
});

test.each(['not-json', '{}'])(
  'replaces invalid state (%s) only after restarting recovery',
  async raw => {
    stored = raw;
    expect(await probe(180)).toBe('ingest_recovering');
    expect(await probe(240)).toBe('ingest_recovering');
    expect(await probe(300)).toBeNull();
  }
);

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
