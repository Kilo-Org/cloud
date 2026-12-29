import { afterEach, expect, it, vi } from 'vitest';

import { DataRateLimit } from './data-rate-limit';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('charges before the first request and buys exactly ten credits', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(120_000);
  const limit = vi.fn(async () => ({ success: true }));
  const session = new DataRateLimit();
  for (let index = 0; index < 30; index++)
    expect((await session.admit({ limit }, 'user')).ok).toBe(true);
  expect(limit).toHaveBeenCalledTimes(3);
  expect(limit).toHaveBeenCalledWith({ key: 'user' });
});

it('bounds one user across many sessions including each first request', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(120_000);
  let charged = 0;
  const limit = vi.fn(async () => ({ success: ++charged <= 120 }));
  const sessions = Array.from({ length: 150 }, () => new DataRateLimit());
  let admitted = 0;
  for (const session of sessions) {
    if ((await session.admit({ limit }, 'user')).ok) admitted++;
  }
  expect(admitted).toBe(120);
  for (const session of sessions.slice(0, 120)) {
    for (let index = 0; index < 9; index++)
      if ((await session.admit({ limit }, 'user')).ok) admitted++;
  }
  expect(admitted).toBe(1200);
  expect((await sessions[0]!.admit({ limit }, 'user')).ok).toBe(false);
});

it('enforces the instance-local session budget even across users', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(120_000);
  const limit = vi.fn(async () => ({ success: true }));
  const session = new DataRateLimit();
  for (let index = 0; index < 1200; index++)
    expect((await session.admit({ limit }, `user-${index % 2}`)).ok).toBe(true);
  expect(await session.admit({ limit }, 'other')).toMatchObject({
    ok: false,
    error: { code: 'rate_limited', details: { retryAt: 180_000 } },
  });
  expect(limit).toHaveBeenCalledTimes(120);
});

it('expires unused credits at the period boundary', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(179_999);
  const limit = vi.fn(async () => ({ success: true }));
  const session = new DataRateLimit();
  expect((await session.admit({ limit }, 'user')).ok).toBe(true);
  now.mockReturnValue(180_000);
  expect((await session.admit({ limit }, 'user')).ok).toBe(true);
  expect(limit).toHaveBeenCalledTimes(2);
});

it('does not carry a block purchased across the period boundary', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(179_999);
  const limit = vi.fn(async () => {
    now.mockReturnValue(180_000);
    return { success: limit.mock.calls.length === 1 };
  });
  expect((await new DataRateLimit().admit({ limit }, 'user')).ok).toBe(false);
  expect(limit).toHaveBeenCalledTimes(2);
});

it('serializes concurrent purchases without admitting uncharged requests', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(120_000);
  const limit = vi.fn(async () => ({ success: limit.mock.calls.length === 1 }));
  const session = new DataRateLimit();
  const results = await Promise.all(
    Array.from({ length: 30 }, () => session.admit({ limit }, 'user'))
  );
  expect(results.filter(result => result.ok)).toHaveLength(10);
});

it('never shares prepaid credits between users of one organization session', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(120_000);
  const limit = vi.fn(async ({ key }: { key: string }) => ({ success: key === 'allowed' }));
  const session = new DataRateLimit();
  expect((await session.admit({ limit }, 'allowed')).ok).toBe(true);
  expect((await session.admit({ limit }, 'denied')).ok).toBe(false);
});

it('keeps a repurchase after a boundary retry within the original admission deadline', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(59_500);
  const { promise: first, resolve: resolveFirst } = Promise.withResolvers<{ success: boolean }>();
  let calls = 0;
  const limit = vi.fn<RateLimit['limit']>(() => {
    calls++;
    return calls === 1 ? first : new Promise<never>(() => {});
  });
  const session = new DataRateLimit(1_000);
  let result: Awaited<ReturnType<DataRateLimit['admit']>> | undefined;
  const admission = session.admit({ limit }, 'user').then(value => {
    result = value;
  });
  expect(limit).toHaveBeenCalledTimes(1);
  vi.setSystemTime(60_499);
  resolveFirst({ success: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(limit).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  await admission;
  expect(result).toMatchObject({ ok: false, error: { code: 'service_overloaded' } });
});

it('fails closed after one bounded timeout and recovers immediately for subsequent requests', async () => {
  const hung = vi.fn<RateLimit['limit']>(() => new Promise<never>(() => {}));
  const session = new DataRateLimit(20);
  expect(await session.admit({ limit: hung }, 'user')).toMatchObject({
    ok: false,
    error: { code: 'service_overloaded', details: { retryAt: expect.any(Number) } },
  });
  expect(hung).toHaveBeenCalledTimes(1);
  const healthy = vi.fn<RateLimit['limit']>(async () => ({ success: true }));
  expect((await session.admit({ limit: healthy }, 'user')).ok).toBe(true);
  expect(healthy).toHaveBeenCalledTimes(1);
}, 500);

it('coalesces concurrent same-user purchases behind one bounded timeout', async () => {
  const hung = vi.fn<RateLimit['limit']>(() => new Promise<never>(() => {}));
  const session = new DataRateLimit(20);
  const results = await Promise.all(
    Array.from({ length: 8 }, () => session.admit({ limit: hung }, 'same'))
  );
  expect(hung).toHaveBeenCalledTimes(1);
  expect(results.every(result => !result.ok && result.error.code === 'service_overloaded')).toBe(
    true
  );
}, 500);

it('does not block another user with prepaid credits behind a hung purchase', async () => {
  const funded = vi.fn<RateLimit['limit']>(async () => ({ success: true }));
  const session = new DataRateLimit(20);
  expect((await session.admit({ limit: funded }, 'funded')).ok).toBe(true);
  const hang = vi.fn<RateLimit['limit']>(({ key }) =>
    key === 'hung' ? new Promise<never>(() => {}) : Promise.resolve({ success: true })
  );
  let hungSettled = false;
  const hung = session.admit({ limit: hang }, 'hung');
  void hung.then(
    () => {
      hungSettled = true;
    },
    () => {
      hungSettled = true;
    }
  );
  expect((await session.admit({ limit: hang }, 'funded')).ok).toBe(true);
  expect(hungSettled).toBe(false);
  expect(hang).toHaveBeenCalledTimes(1);
  expect(await hung).toMatchObject({ ok: false, error: { code: 'service_overloaded' } });
}, 500);

it('does not grant credits when a timed-out limiter resolves later', async () => {
  const { promise: late, resolve } = Promise.withResolvers<{ success: boolean }>();
  const session = new DataRateLimit(20);
  expect(await session.admit({ limit: () => late }, 'user')).toMatchObject({
    ok: false,
    error: { code: 'service_overloaded' },
  });
  resolve({ success: true });
  await Promise.resolve();
  await Promise.resolve();
  const denied = vi.fn<RateLimit['limit']>(async () => ({ success: false }));
  expect(await session.admit({ limit: denied }, 'user')).toMatchObject({
    ok: false,
    error: { code: 'rate_limited' },
  });
  expect(denied).toHaveBeenCalledTimes(1);
}, 500);

it('suppresses a late limiter rejection after a timeout', async () => {
  const { promise: late, reject } = Promise.withResolvers<{ success: boolean }>();
  const session = new DataRateLimit(20);
  expect(await session.admit({ limit: () => late }, 'user')).toMatchObject({
    ok: false,
    error: { code: 'service_overloaded' },
  });
  reject(new Error('late limiter failure'));
  await Promise.resolve();
  await Promise.resolve();
  const healthy = vi.fn<RateLimit['limit']>(async () => ({ success: true }));
  expect((await session.admit({ limit: healthy }, 'user')).ok).toBe(true);
  expect(healthy).toHaveBeenCalledTimes(1);
}, 500);

it('fails closed when the limiter rejects or throws synchronously', async () => {
  for (const limiter of [
    { limit: async () => Promise.reject(new Error('provider down')) },
    {
      limit: () => {
        throw new Error('provider down');
      },
    },
  ]) {
    const session = new DataRateLimit(20);
    expect(await session.admit(limiter as RateLimit, 'user')).toMatchObject({
      ok: false,
      error: { code: 'service_overloaded' },
    });
    const healthy = vi.fn<RateLimit['limit']>(async () => ({ success: true }));
    expect((await session.admit({ limit: healthy }, 'user')).ok).toBe(true);
    expect(healthy).toHaveBeenCalledTimes(1);
  }
});

it('logs one bounded failure event on every data-plane limiter fault without leaking identifiers', async () => {
  vi.restoreAllMocks();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.useFakeTimers();
  vi.setSystemTime(120_000);

  const secret = 'secret-user-key';
  const overloaded = { ok: false, error: { code: 'service_overloaded' } };

  expect(
    await new DataRateLimit(50).admit(
      {
        limit: () => {
          throw new Error('provider down');
        },
      },
      secret
    )
  ).toMatchObject(overloaded);
  expect(
    await new DataRateLimit(50).admit(
      { limit: async () => Promise.reject(new Error(secret)) },
      secret
    )
  ).toMatchObject(overloaded);

  const invalidOutcomes: RateLimit[] = [
    { limit: async () => undefined } as unknown as RateLimit,
    { limit: async () => ({ success: 'true' }) } as unknown as RateLimit,
    {
      limit: async () => ({
        get success(): boolean {
          throw new Error(secret);
        },
      }),
    } as unknown as RateLimit,
  ];
  for (const limiter of invalidOutcomes) {
    expect(await new DataRateLimit(50).admit(limiter, secret)).toMatchObject(overloaded);
  }

  const hung = new DataRateLimit(50);
  const pending = hung.admit({ limit: () => new Promise<never>(() => {}) }, secret);
  await vi.advanceTimersByTimeAsync(50);
  expect(await pending).toMatchObject(overloaded);

  const { promise: first, resolve: resolveFirst } = Promise.withResolvers<{ success: boolean }>();
  vi.setSystemTime(59_500);
  let calls = 0;
  const boundary = new DataRateLimit(1_000);
  const boundaryAdmission = boundary.admit(
    {
      limit: () => (++calls === 1 ? first : new Promise<never>(() => {})),
    },
    secret
  );
  vi.setSystemTime(61_000);
  resolveFirst({ success: true });
  await Promise.resolve();
  await Promise.resolve();
  expect(await boundaryAdmission).toMatchObject(overloaded);

  vi.setSystemTime(120_000);
  const coalesced = new DataRateLimit(50);
  const shared = { limit: () => new Promise<never>(() => {}) };
  const admissions = Promise.all(Array.from({ length: 4 }, () => coalesced.admit(shared, secret)));
  await vi.advanceTimersByTimeAsync(50);
  expect((await admissions).every(result => !result.ok)).toBe(true);

  const { promise: late, resolve: resolveLate } = Promise.withResolvers<{ success: boolean }>();
  const lateSession = new DataRateLimit(50);
  const lateAdmission = lateSession.admit({ limit: () => late }, secret);
  await vi.advanceTimersByTimeAsync(50);
  expect(await lateAdmission).toMatchObject(overloaded);
  resolveLate({ success: true });
  await Promise.resolve();
  await Promise.resolve();

  expect(warn.mock.calls).toEqual([
    [{ event: 'session_sync_rate_limiter_failure', kind: 'error' }],
    [{ event: 'session_sync_rate_limiter_failure', kind: 'error' }],
    [{ event: 'session_sync_rate_limiter_failure', kind: 'malformed_outcome' }],
    [{ event: 'session_sync_rate_limiter_failure', kind: 'invalid_success' }],
    [{ event: 'session_sync_rate_limiter_failure', kind: 'outcome_read_error' }],
    [{ event: 'session_sync_rate_limiter_failure', kind: 'timeout' }],
    [{ event: 'session_sync_rate_limiter_failure', kind: 'timeout' }],
    [{ event: 'session_sync_rate_limiter_failure', kind: 'timeout' }],
    [{ event: 'session_sync_rate_limiter_failure', kind: 'timeout' }],
  ]);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
  expect(JSON.stringify(warn.mock.calls)).not.toContain('provider down');
});
