import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  RATE_LIMIT_MESSAGE,
  RATE_LIMIT_PERIOD_MS,
  RATE_LIMIT_TIMEOUT_MS,
  rateLimit,
} from './rate-limit';

const NOW = 1_700_000_000_000;
const OVERLOADED_MESSAGE = 'Session synchronization is temporarily overloaded';

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function expectOverloaded(response: Response | undefined): Promise<void> {
  expect(response).toBeInstanceOf(Response);
  if (!(response instanceof Response)) throw new Error('expected an overloaded response');
  expect(response.status).toBe(503);
  expect(response.headers.get('Retry-After')).toBe('3');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  const retryAt = Date.now() + 3_000;
  expect(await response.json()).toEqual({
    error: {
      code: 'service_overloaded',
      message: OVERLOADED_MESSAGE,
      retryAt,
      details: { retryAt },
    },
  });
}

async function expectDenied(response: Response | undefined): Promise<void> {
  expect(response).toBeInstanceOf(Response);
  if (!(response instanceof Response)) throw new Error('expected a denied response');
  expect(response.status).toBe(429);
  expect(response.headers.get('Retry-After')).toBe('60');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({
    error: {
      code: 'rate_limited',
      message: RATE_LIMIT_MESSAGE,
      retryAt: Date.now() + RATE_LIMIT_PERIOD_MS,
      details: { retryAt: Date.now() + RATE_LIMIT_PERIOD_MS },
    },
  });
}

it('allows requests when the limiter is absent or admits within the timeout', async () => {
  expect(await rateLimit(undefined, 'absent')).toBeUndefined();
  expect(await rateLimit({ limit: async () => ({ success: true }) }, 'allowed')).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it('returns the bounded retry contract when the limiter denies', async () => {
  await expectDenied(await rateLimit({ limit: async () => ({ success: false }) }, 'denied'));
  expect(vi.getTimerCount()).toBe(0);
});

it('fails closed with 503 when the limiter rejects, throws, or returns a malformed outcome', async () => {
  const malformed: unknown[] = [
    undefined,
    null,
    true,
    42,
    {},
    { success: 'true' },
    { success: 1 },
    { success: null },
    {
      get success(): boolean {
        throw new Error('malformed outcome getter');
      },
    },
  ];
  const limiters: unknown[] = [
    { limit: async () => Promise.reject(new Error('binding rejected')) },
    {
      limit: () => {
        throw new Error('binding threw synchronously');
      },
    },
    ...malformed.map(value => ({ limit: async () => value })),
  ];
  for (const limiter of limiters) {
    await expectOverloaded(await rateLimit(limiter as RateLimit, 'fault'));
    expect(vi.getTimerCount()).toBe(0);
  }
  expect(await rateLimit({ limit: async () => ({ success: true }) }, 'recovered')).toBeUndefined();
});

it('logs a bounded failure kind without the limiter key on fault paths', async () => {
  vi.restoreAllMocks();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const malformed: unknown[] = [
    undefined,
    { success: 'true' },
    {
      get success(): boolean {
        throw new Error('malformed outcome getter');
      },
    },
  ];
  const hiddenKey = 'secret-limiter-key';
  await rateLimit({ limit: async () => Promise.reject(new Error(hiddenKey)) }, hiddenKey);
  await rateLimit(
    {
      limit: () => {
        throw new Error(hiddenKey);
      },
    },
    hiddenKey
  );
  for (const value of malformed) {
    await rateLimit({ limit: async () => value } as RateLimit, hiddenKey);
  }
  const hung = Promise.withResolvers<{ success: boolean }>();
  const pending = rateLimit({ limit: () => hung.promise }, hiddenKey);
  await vi.advanceTimersByTimeAsync(RATE_LIMIT_TIMEOUT_MS);
  await pending;

  expect(warn.mock.calls).toEqual([
    [{ event: 'session_sync_rate_limiter_failure', kind: 'error' }],
    [{ event: 'session_sync_rate_limiter_failure', kind: 'error' }],
    [{ event: 'session_sync_rate_limiter_failure', kind: 'malformed_outcome' }],
    [{ event: 'session_sync_rate_limiter_failure', kind: 'invalid_success' }],
    [{ event: 'session_sync_rate_limiter_failure', kind: 'outcome_read_error' }],
    [{ event: 'session_sync_rate_limiter_failure', kind: 'timeout' }],
  ]);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(hiddenKey);
  hung.resolve({ success: true });
  await Promise.resolve();
  await Promise.resolve();
  expect(warn).toHaveBeenCalledTimes(6);
});

it('times out a hung limiter and suppresses a late resolution', async () => {
  const { promise, resolve } = Promise.withResolvers<{ success: boolean }>();
  let settled = false;
  const pending = rateLimit({ limit: () => promise }, 'hung');
  void pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );
  await vi.advanceTimersByTimeAsync(RATE_LIMIT_TIMEOUT_MS - 1);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await expectOverloaded(await pending);
  resolve({ success: true });
  await Promise.resolve();
  await Promise.resolve();
  expect(vi.getTimerCount()).toBe(0);
  expect(await rateLimit({ limit: async () => ({ success: true }) }, 'recovered')).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it('times out a hung limiter and suppresses a late rejection', async () => {
  const { promise, reject } = Promise.withResolvers<{ success: boolean }>();
  const pending = rateLimit({ limit: () => promise }, 'hung');
  await vi.advanceTimersByTimeAsync(RATE_LIMIT_TIMEOUT_MS);
  await expectOverloaded(await pending);
  reject(new Error('late binding rejection'));
  await Promise.resolve();
  await Promise.resolve();
  expect(vi.getTimerCount()).toBe(0);
  expect(await rateLimit({ limit: async () => ({ success: true }) }, 'recovered')).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it('isolates concurrent limiter faults from healthy requests and leaks no timers', async () => {
  const hung = Promise.withResolvers<{ success: boolean }>();
  let hungSettled = false;
  const hungRequest = rateLimit({ limit: () => hung.promise }, 'hung');
  void hungRequest.then(
    () => {
      hungSettled = true;
    },
    () => {
      hungSettled = true;
    }
  );
  const rejectedRequest = rateLimit(
    { limit: async () => Promise.reject(new Error('binding rejected')) },
    'rejected'
  );
  const healthyRequest = rateLimit({ limit: async () => ({ success: true }) }, 'healthy');

  expect(await healthyRequest).toBeUndefined();
  await expectOverloaded(await rejectedRequest);
  expect(hungSettled).toBe(false);

  await vi.advanceTimersByTimeAsync(RATE_LIMIT_TIMEOUT_MS);
  await expectOverloaded(await hungRequest);
  expect(hungSettled).toBe(true);
  hung.reject(new Error('late binding rejection'));
  await Promise.resolve();
  await Promise.resolve();
  expect(vi.getTimerCount()).toBe(0);
});

function seeded(seed: number): () => number {
  return () => {
    let value = (seed += 0x6d2b79f5);
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

it('survives a deterministic seeded sequence of injected limiter faults', async () => {
  const random = seeded(0x5eed1234);
  const kinds = [
    'allow',
    'deny',
    'reject',
    'throw',
    'malformed',
    'timeout-resolve',
    'timeout-reject',
  ] as const;
  for (let step = 0; step < 35; step++) {
    const kind = kinds[Math.floor(random() * kinds.length)]!;
    const key = `seeded-${step}`;
    if (kind === 'allow') {
      const limiter = vi.fn<RateLimit['limit']>(async () => ({ success: true }));
      expect(await rateLimit({ limit: limiter }, key)).toBeUndefined();
      expect(limiter).toHaveBeenCalledExactlyOnceWith({ key });
    } else if (kind === 'deny') {
      const limiter = vi.fn<RateLimit['limit']>(async () => ({ success: false }));
      await expectDenied(await rateLimit({ limit: limiter }, key));
      expect(limiter).toHaveBeenCalledExactlyOnceWith({ key });
    } else if (kind === 'reject') {
      await expectOverloaded(
        await rateLimit({ limit: async () => Promise.reject(new Error(key)) }, key)
      );
    } else if (kind === 'throw') {
      await expectOverloaded(
        await rateLimit(
          {
            limit: () => {
              throw new Error(key);
            },
          },
          key
        )
      );
    } else if (kind === 'malformed') {
      await expectOverloaded(
        await rateLimit({ limit: async () => ({ success: 'maybe' }) as never }, key)
      );
    } else {
      const deferred = Promise.withResolvers<{ success: boolean }>();
      const pending = rateLimit({ limit: () => deferred.promise }, key);
      await vi.advanceTimersByTimeAsync(RATE_LIMIT_TIMEOUT_MS);
      await expectOverloaded(await pending);
      if (kind === 'timeout-resolve') deferred.resolve({ success: true });
      else deferred.reject(new Error(key));
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(await rateLimit({ limit: async () => ({ success: true }) }, `${key}-healthy`)).toBe(
      undefined
    );
    expect(vi.getTimerCount()).toBe(0);
  }
});
