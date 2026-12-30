jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsCallerToken: jest.fn(),
  stsTokenFailure: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  getEnvVariable: (name: string) =>
    name === 'NEXT_PUBLIC_EVENT_SERVICE_URL' ? 'ws://localhost:8809/' : undefined,
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  SESSION_INGEST_WORKER_URL: 'http://localhost:8821/',
}));
jest.mock('@/lib/after-response', () => ({ runAfterResponse: jest.fn() }));
jest.mock('@kilocode/db/device-session-realtime-outbox', () => ({
  claimDueDeviceSessionRealtimeCloses: jest.fn(),
  DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS: ['session-ingest', 'event-service'],
  enqueueDeviceSessionRealtimeCloses: jest.fn(),
  markDeviceSessionRealtimeCloseDelivered: jest.fn(),
  markDeviceSessionRealtimeCloseFailed: jest.fn(),
  markDeviceSessionRealtimeCloseRetryOrFailed: jest.fn(),
}));

import { stsCallerToken, stsTokenFailure } from '@kilocode/web-shared/lib/sts-service-tokens';
import {
  claimDueDeviceSessionRealtimeCloses,
  enqueueDeviceSessionRealtimeCloses,
  markDeviceSessionRealtimeCloseDelivered,
  markDeviceSessionRealtimeCloseFailed,
  markDeviceSessionRealtimeCloseRetryOrFailed,
} from '@kilocode/db/device-session-realtime-outbox';
import type { DeviceSessionRealtimeCloseRow } from '@kilocode/db/schema';
import {
  isDeviceSessionActive,
  resetDeviceSessionCacheForTest,
} from '@kilocode/web-shared/lib/auth/device-session-cache';
import { runAfterResponse } from '@/lib/after-response';
import {
  claimAndDispatchDeviceSessionRealtimeCloses,
  closeBlockedAccounts,
  closeDeviceSessionRealtimeConnections,
  dispatchClaimedDeviceSessionRealtimeClose,
  dispatchClaimedDeviceSessionRealtimeCloses,
  scheduleDeviceSessionRealtimeClose,
} from './device-session-realtime';

const mockEnqueue = jest.mocked(enqueueDeviceSessionRealtimeCloses);
const mockClaimDue = jest.mocked(claimDueDeviceSessionRealtimeCloses);
const mockMarkDelivered = jest.mocked(markDeviceSessionRealtimeCloseDelivered);
const mockMarkFailed = jest.mocked(markDeviceSessionRealtimeCloseFailed);
const mockMarkRetry = jest.mocked(markDeviceSessionRealtimeCloseRetryOrFailed);

function claimedRow(
  overrides: Partial<DeviceSessionRealtimeCloseRow> = {}
): DeviceSessionRealtimeCloseRow {
  return {
    id: 'close-row-1',
    kilo_user_id: 'user-1',
    device_session_id: 'session-1',
    receiver: 'session-ingest',
    status: 'sending',
    attempts: 0,
    next_attempt_at: null,
    claimed_at: '2026-11-25T12:00:00.000Z',
    last_error: null,
    created_at: '2026-11-25T12:00:00.000Z',
    delivered_at: null,
    ...overrides,
  };
}

const mint = jest.mocked(stsCallerToken);
const tokenFailure = jest.mocked(stsTokenFailure);
const runtime = process.env;

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...runtime });
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  delete process.env.INTERNAL_API_SECRET;
  mint.mockResolvedValue('synthetic-sts-token');
  mockEnqueue.mockReset().mockResolvedValue([]);
  mockClaimDue.mockReset().mockResolvedValue([]);
  mockMarkDelivered.mockReset().mockResolvedValue(null);
  mockMarkFailed.mockReset().mockResolvedValue(null);
  mockMarkRetry.mockReset().mockResolvedValue(null);
  jest.mocked(runAfterResponse).mockReset().mockResolvedValue(undefined);
  jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response(null, { status: 204 }));
});

afterEach(() => {
  jest.restoreAllMocks();
  mint.mockReset();
  tokenFailure.mockReset();
});

it('uses only STS and rejects redirects on both local edges', async () => {
  await closeDeviceSessionRealtimeConnections({
    kiloUserId: 'user-1',
    deviceSessionId: 'session-1',
  });
  const sentBodies = new Map<string, unknown>();
  jest.mocked(fetch).mock.calls.forEach(([url, init]) => {
    const parsed = new URL(String(url));
    sentBodies.set(`${parsed.port}${parsed.pathname}`, JSON.parse(String(init?.body)));
  });
  expect(sentBodies.get('8821/internal/device-session/revoke')).toEqual({
    kiloUserId: 'user-1',
    deviceSessionId: 'session-1',
  });
  expect(sentBodies.get('8809/internal/device-session/revoke')).toEqual({
    userId: 'user-1',
    deviceSessionId: 'session-1',
  });
  for (const [audience, port] of [
    ['session-ingest', 8821],
    ['event-service', 8809],
  ] as const) {
    expect(mint).toHaveBeenCalledWith('development', {
      audience,
      scope: `${audience}:device-sessions.close`,
    });
    expect(fetch).toHaveBeenCalledWith(
      `http://localhost:${port}/internal/device-session/revoke`,
      expect.objectContaining({
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer synthetic-sts-token',
        },
        redirect: 'error',
      })
    );
  }
});

it.each(['staging', 'preview'])('skips %s without minting or sending', async target => {
  process.env.VERCEL_ENV = 'preview';
  process.env.VERCEL_TARGET_ENV = target;
  const log = jest.spyOn(console, 'warn').mockImplementation(() => {});
  await expect(closeDeviceSessionRealtimeConnections({ kiloUserId: 'user-1' })).resolves.toEqual({
    'session-ingest': 1,
    'event-service': 1,
  });
  expect(mint).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  for (const target of ['session-ingest', 'event-service']) {
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'device_session_realtime_close_skipped',
        target,
        reason: 'sts_production_only',
      })
    );
  }
});

it('reports a denied mint and a non-ok response as unconfirmed', async () => {
  mint.mockRejectedValueOnce(new Error('denied'));
  tokenFailure.mockReturnValueOnce({
    errorName: 'ServiceTokenError',
    reason: 'denied',
    deniedReason: 'unknown_scope',
  });
  jest.mocked(fetch).mockImplementation(async () => new Response(null, { status: 503 }));
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  await expect(closeDeviceSessionRealtimeConnections({ kiloUserId: 'user-1' })).resolves.toEqual({
    'session-ingest': 1,
    'event-service': 1,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith(
    JSON.stringify({
      event: 'device_session_realtime_close_failed',
      target: 'session-ingest',
      reason: 'credential_refused',
    })
  );
  expect(log).toHaveBeenCalledWith(
    JSON.stringify({
      event: 'device_session_realtime_close_failed',
      target: 'event-service',
      reason: 'http_status',
      status: 503,
    })
  );
});

it('counts an after-response scheduling failure without logging its contents', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.mocked(runAfterResponse).mockImplementationOnce(async (_work, onFailure) => {
    onFailure?.(new Error('synthetic-private-value'));
  });
  await expect(
    scheduleDeviceSessionRealtimeClose({ kiloUserId: 'user-1' })
  ).resolves.toBeUndefined();
  expect(log.mock.calls).toEqual([
    [
      JSON.stringify({
        event: 'device_session_realtime_close_failed',
        target: 'both',
        reason: 'scheduling',
      }),
    ],
  ]);
});

it('delivers two full 1,000-account batches within their budgets even at 4.9 seconds per request', async () => {
  jest.useFakeTimers();
  try {
    const seen: string[][] = [];
    let inFlight = 0;
    let peak = 0;
    jest.mocked(fetch).mockImplementation(async (_url, init) => {
      const { userIds } = JSON.parse(String(init?.body)) as { userIds: string[] };
      seen.push(userIds);
      peak = Math.max(peak, ++inFlight);
      await new Promise(resolve => setTimeout(resolve, 4_900));
      inFlight--;
      return Response.json({ confirmed: userIds.length, failed: 0, timedOut: 0, unattempted: 0 });
    });
    for (let batch = 0; batch < 2; batch++) {
      const start = Date.now();
      const ids = Array.from({ length: 1000 }, (_, index) => `user-${batch}-${index}`);
      const result = closeBlockedAccounts(ids);
      await jest.advanceTimersByTimeAsync(9_800);
      expect(await result).toEqual({ 'session-ingest': 0, 'event-service': 0 });
      expect(Date.now() - start).toBe(9_800);
      for (const id of ids) expect(seen.flat().filter(value => value === id)).toHaveLength(2);
    }
    expect(seen).toHaveLength(40);
    expect(peak).toBe(10);
  } finally {
    jest.useRealTimers();
  }
});

it('accounts for partial replies, failed receivers, and work that did not start without retry', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  jest
    .mocked(fetch)
    .mockImplementation(async input =>
      String(input).includes('8821')
        ? Response.json({ confirmed: 1, failed: 1, timedOut: 0, unattempted: 0 })
        : new Response(null, { status: 503 })
    );
  expect(await closeBlockedAccounts(['user-1', 'user-2'])).toEqual({
    'session-ingest': 1,
    'event-service': 2,
  });
  expect(await closeBlockedAccounts(['user-3'], Date.now())).toEqual({
    'session-ingest': 1,
    'event-service': 1,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(log).toHaveBeenCalledWith(
    JSON.stringify({
      event: 'device_session_realtime_close_batch_unconfirmed',
      target: 'event-service',
      reason: 'unattempted',
      count: 1,
    })
  );
});

it('adds mixed results from concurrent chunks independently for each receiver', async () => {
  const replies = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  const started = Promise.withResolvers<void>();
  const totals = { 'session-ingest': [3, 5, 0], 'event-service': [7, 2, 0] };
  let requests = 0;
  jest.mocked(fetch).mockImplementation(async (url, init) => {
    const { userIds } = JSON.parse(String(init?.body)) as { userIds: string[] };
    const chunk = Number(userIds[0].split('-')[1]);
    const receiver = String(url).includes(':8821') ? 'session-ingest' : 'event-service';
    if (++requests === 6) started.resolve();
    await replies[chunk].promise;
    const failed = totals[receiver][chunk];
    return Response.json({
      confirmed: userIds.length - failed,
      failed,
      timedOut: 0,
      unattempted: 0,
    });
  });
  const ids = Array.from({ length: 201 }, (_, index) => `user-${Math.floor(index / 100)}-${index}`);
  const result = closeBlockedAccounts(ids);
  await started.promise;
  for (const reply of replies) reply.resolve();
  await expect(result).resolves.toEqual({ 'session-ingest': 8, 'event-service': 9 });
});

it('enqueues outbox rows for unconfirmed direct closes and keeps the counts', async () => {
  jest.mocked(fetch).mockImplementation(async () => new Response(null, { status: 503 }));
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});

  await expect(closeDeviceSessionRealtimeConnections({ kiloUserId: 'user-1' })).resolves.toEqual({
    'session-ingest': 1,
    'event-service': 1,
  });
  expect(mockEnqueue).toHaveBeenCalledWith(expect.anything(), [
    { kiloUserId: 'user-1', deviceSessionId: null, receiver: 'session-ingest' },
    { kiloUserId: 'user-1', deviceSessionId: null, receiver: 'event-service' },
  ]);
  expect(log).toHaveBeenCalled();
});

it('leaves the outbox row pending when the immediate scheduled send fails', async () => {
  const row = claimedRow();
  mockClaimDue.mockResolvedValue([row]);
  mockMarkRetry.mockResolvedValue({ outcome: 'retried', row: { ...row, status: 'pending' } });
  jest.mocked(fetch).mockImplementation(async () => new Response(null, { status: 503 }));
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.mocked(runAfterResponse).mockImplementationOnce(async (work: () => Promise<void>) => {
    await work();
  });

  await scheduleDeviceSessionRealtimeClose({ kiloUserId: 'user-1', deviceSessionId: 'session-1' });

  // Both receivers are enqueued durably before the immediate attempt.
  expect(mockEnqueue).toHaveBeenCalledWith(expect.anything(), [
    { kiloUserId: 'user-1', deviceSessionId: 'session-1', receiver: 'session-ingest' },
    { kiloUserId: 'user-1', deviceSessionId: 'session-1', receiver: 'event-service' },
  ]);
  // The failed immediate send marks the claimed row for retry (pending again
  // with backoff), never delivered.
  expect(mockMarkRetry).toHaveBeenCalledWith(expect.anything(), {
    id: 'close-row-1',
    claimedAt: '2026-11-25T12:00:00.000Z',
    reason: 'http_status',
  });
  expect(mockMarkDelivered).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalled();
});

it('marks a claimed close delivered when the drainer send is confirmed', async () => {
  const row = claimedRow();
  mockMarkDelivered.mockResolvedValue({ ...row, status: 'delivered' });

  await expect(dispatchClaimedDeviceSessionRealtimeClose(row)).resolves.toBe('delivered');
  expect(mockMarkDelivered).toHaveBeenCalledWith(expect.anything(), {
    id: 'close-row-1',
    claimedAt: '2026-11-25T12:00:00.000Z',
  });
  expect(mockMarkRetry).not.toHaveBeenCalled();
  expect(mockMarkFailed).not.toHaveBeenCalled();
});

it('fails a claimed close with an unrecognized receiver without sending', async () => {
  const row = claimedRow({ receiver: 'unknown-receiver' as never });
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});

  await expect(dispatchClaimedDeviceSessionRealtimeClose(row)).resolves.toBe('failed');
  expect(fetch).not.toHaveBeenCalled();
  expect(mockMarkFailed).toHaveBeenCalledWith(expect.anything(), {
    id: 'close-row-1',
    claimedAt: '2026-11-25T12:00:00.000Z',
    reason: 'invalid_receiver',
  });
  expect(mockMarkRetry).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith(
    JSON.stringify({
      event: 'device_session_realtime_close_failed',
      target: 'unknown',
      reason: 'invalid_receiver',
    })
  );
});

it('marks a claimed close failed on a terminal send outcome', async () => {
  const row = claimedRow({ receiver: 'event-service' });
  jest.mocked(fetch).mockImplementation(async () => new Response(null, { status: 400 }));
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});

  await expect(dispatchClaimedDeviceSessionRealtimeClose(row)).resolves.toBe('failed');
  expect(mockMarkFailed).toHaveBeenCalledWith(expect.anything(), {
    id: 'close-row-1',
    claimedAt: '2026-11-25T12:00:00.000Z',
    reason: 'http_status',
  });
  expect(log).toHaveBeenCalled();
});
it.each([401, 403, 404])(
  'marks a claimed close for retry on fixable receiver HTTP %i',
  async status => {
    const row = claimedRow({ receiver: 'event-service' });
    mockMarkRetry.mockResolvedValue({ outcome: 'retried', row: { ...row, status: 'pending' } });
    jest.mocked(fetch).mockImplementation(async () => new Response(null, { status }));
    jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(dispatchClaimedDeviceSessionRealtimeClose(row)).resolves.toBe('retried');
    expect(mockMarkRetry).toHaveBeenCalledWith(expect.anything(), {
      id: 'close-row-1',
      claimedAt: '2026-11-25T12:00:00.000Z',
      reason: 'http_status',
    });
    expect(mockMarkFailed).not.toHaveBeenCalled();
  }
);

it('marks a claimed close for retry when the credential is refused', async () => {
  const row = claimedRow();
  mint.mockRejectedValueOnce(new Error('denied'));
  tokenFailure.mockReturnValueOnce({
    errorName: 'ServiceTokenError',
    reason: 'denied',
    deniedReason: 'unknown_scope',
  });
  mockMarkRetry.mockResolvedValue({ outcome: 'retried', row: { ...row, status: 'pending' } });
  jest.spyOn(console, 'error').mockImplementation(() => {});

  await expect(dispatchClaimedDeviceSessionRealtimeClose(row)).resolves.toBe('retried');
  expect(mockMarkRetry).toHaveBeenCalledWith(expect.anything(), {
    id: 'close-row-1',
    claimedAt: '2026-11-25T12:00:00.000Z',
    reason: 'credential_refused',
  });
  expect(mockMarkFailed).not.toHaveBeenCalled();
});

it('falls back to the direct send when the scheduled enqueue fails', async () => {
  // Regression: the schedule path discarded the best-effort enqueue result,
  // so a transient insert failure silently dropped the socket close.
  mockEnqueue.mockRejectedValueOnce(new Error('db unavailable'));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.mocked(runAfterResponse).mockImplementationOnce(async (work: () => Promise<void>) => {
    await work();
  });

  await scheduleDeviceSessionRealtimeClose({ kiloUserId: 'user-1', deviceSessionId: 'session-1' });

  // The direct close runs for both receivers and no outbox claim is attempted.
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(mockClaimDue).not.toHaveBeenCalled();
});

it('drops the cached sessions of a revoked user', async () => {
  resetDeviceSessionCacheForTest();
  await isDeviceSessionActive('session-1', 'user-1', async () => true);

  await scheduleDeviceSessionRealtimeClose({ kiloUserId: 'user-1' });

  expect(await isDeviceSessionActive('session-1', 'user-1', async () => false)).toBe(false);
});

it('isolates one row mark failure from the rest of a claimed batch', async () => {
  const first = claimedRow({ id: 'close-row-1' });
  const second = claimedRow({ id: 'close-row-2', receiver: 'event-service' });
  mockMarkDelivered
    .mockRejectedValueOnce(new Error('deadlock'))
    .mockResolvedValue({ ...second, status: 'delivered' });
  jest.spyOn(console, 'error').mockImplementation(() => {});

  await expect(
    dispatchClaimedDeviceSessionRealtimeCloses([first, second], Date.now() + 10_000)
  ).resolves.toEqual({ delivered: 1, retried: 0, failed: 1 });
});

it('claims due rows in bounded 25-row sub-batches and aggregates dispatch counts', async () => {
  const batch = (size: number, prefix: string) =>
    Array.from({ length: size }, (_, index) => claimedRow({ id: `${prefix}-${index}` }));
  mockClaimDue
    .mockResolvedValueOnce(batch(25, 'a'))
    .mockResolvedValueOnce(batch(25, 'b'))
    .mockResolvedValueOnce(batch(10, 'c'));

  await expect(
    claimAndDispatchDeviceSessionRealtimeCloses(60, Date.now() + 10_000)
  ).resolves.toEqual({ claimed: 60, delivered: 60, retried: 0, failed: 0 });
  expect(mockClaimDue).toHaveBeenNthCalledWith(1, expect.anything(), 25);
  expect(mockClaimDue).toHaveBeenNthCalledWith(2, expect.anything(), 25);
  expect(mockClaimDue).toHaveBeenNthCalledWith(3, expect.anything(), 10);
  expect(mockClaimDue).toHaveBeenCalledTimes(3);
});

it('does not claim any row once the drain deadline has passed', async () => {
  mockClaimDue.mockResolvedValue([claimedRow()]);

  await expect(claimAndDispatchDeviceSessionRealtimeCloses(100, Date.now() - 1)).resolves.toEqual({
    claimed: 0,
    delivered: 0,
    retried: 0,
    failed: 0,
  });
  expect(mockClaimDue).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
