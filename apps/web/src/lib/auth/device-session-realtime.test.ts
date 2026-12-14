jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsCallerToken: jest.fn(),
  stsTokenFailure: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  getEnvVariable: (name: string) =>
    name === 'NEXT_PUBLIC_EVENT_SERVICE_URL' ? 'ws://localhost:8809/' : undefined,
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  SESSION_INGEST_WORKER_URL: 'http://localhost:8821/',
}));
jest.mock('@/lib/after-response', () => ({ runAfterResponse: jest.fn() }));

import { stsCallerToken, stsTokenFailure } from '@kilocode/web-shared/lib/sts-service-tokens';
import { runAfterResponse } from '@/lib/after-response';
import {
  closeBlockedAccounts,
  closeDeviceSessionRealtimeConnections,
  scheduleDeviceSessionRealtimeClose,
} from './device-session-realtime';

const mint = jest.mocked(stsCallerToken);
const tokenFailure = jest.mocked(stsTokenFailure);
const runtime = process.env;

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...runtime });
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  delete process.env.INTERNAL_API_SECRET;
  mint.mockResolvedValue('synthetic-sts-token');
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
  await closeDeviceSessionRealtimeConnections({ kiloUserId: 'user-1' });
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
