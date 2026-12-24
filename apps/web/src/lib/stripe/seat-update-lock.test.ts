/**
 * Regression tests for the organization seat-update lock: in-process serialization, the Redis
 * lock, and the dedicated-pool Postgres advisory lock that keeps cross-instance serialization
 * when Redis is unavailable or fails.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { pool } from '@kilocode/web-shared/lib/drizzle';
import type * as SeatUpdateLock from '@/lib/stripe/seat-update-lock';

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const store = new Map<string, string>();
  const redisClient = {
    eval: jest.fn(async (script: string, keys: string[], args: unknown[]) => {
      const [key] = keys;
      const [token] = args;
      if (!key) return 0;
      if (script.includes("redis.call('DEL'")) {
        if (store.get(key) !== token) return 0;
        store.delete(key);
        return 1;
      }
      const holder = store.get(key);
      if (holder === undefined) {
        store.set(key, String(token));
        return 1;
      }
      return holder === token ? 1 : 0;
    }),
  };
  const getRedisClient = jest.fn(async () => redisClient);
  return { redisClient, getRedisClient, __store: store };
});

type RedisModuleMock = {
  redisClient: {
    eval: jest.Mock<(script: string, keys: string[], args: unknown[]) => Promise<unknown>>;
  };
  getRedisClient: jest.Mock<() => Promise<unknown>>;
  __store: Map<string, string>;
};

const redisMock = jest.requireMock<RedisModuleMock>('@kilocode/web-shared/lib/redis');

let withSeatUpdateLock: typeof SeatUpdateLock.withSeatUpdateLock;

beforeAll(() => {
  ({ withSeatUpdateLock } = jest.requireActual<typeof SeatUpdateLock>(
    '@/lib/stripe/seat-update-lock'
  ));
});

beforeEach(() => {
  jest.clearAllMocks();
  redisMock.__store.clear();
});

afterEach(() => {
  jest.restoreAllMocks();
});

const uniqueSubscriptionId = () => `sub_seat_lock_test_${crypto.randomUUID()}`;
const redisLockKey = (subscriptionStripeId: string) =>
  `stripe:seat-update-lock:v1:${subscriptionStripeId}`;

async function tryAcquireAdvisoryLock(subscriptionStripeId: string): Promise<{
  acquired: boolean;
  release: () => Promise<void>;
}> {
  const client = await pool.connect();
  const result = await client.query<{ locked: boolean }>(
    'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
    [subscriptionStripeId]
  );
  const acquired = result.rows[0]?.locked === true;
  let released = false;
  return {
    acquired,
    release: async () => {
      if (released) return;
      released = true;
      try {
        if (acquired) {
          await client.query('SELECT pg_advisory_unlock(hashtext($1))', [subscriptionStripeId]);
        }
      } finally {
        client.release();
      }
    },
  };
}

async function assertWaitsForHeldDbLock(subscriptionStripeId: string) {
  const holder = await tryAcquireAdvisoryLock(subscriptionStripeId);
  expect(holder.acquired).toBe(true);
  const run = jest.fn(async () => 'done');
  try {
    const update = withSeatUpdateLock(subscriptionStripeId, run);
    const settledWhileHeld = await Promise.race([
      update.then(
        () => true,
        () => true
      ),
      new Promise<false>(resolve => setTimeout(() => resolve(false), 150)),
    ]);
    expect(settledWhileHeld).toBe(false);
    expect(run).not.toHaveBeenCalled();

    await holder.release();
    await expect(update).resolves.toBe('done');
    expect(run).toHaveBeenCalledTimes(1);

    const probe = await tryAcquireAdvisoryLock(subscriptionStripeId);
    expect(probe.acquired).toBe(true);
    await probe.release();
  } finally {
    await holder.release();
  }
}

describe('withSeatUpdateLock', () => {
  it('serializes concurrent updates for the same subscription in process order', async () => {
    const subscriptionId = uniqueSubscriptionId();
    const events: string[] = [];
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();

    const first = withSeatUpdateLock(subscriptionId, async () => {
      events.push('first-start');
      firstStarted.resolve();
      await releaseFirst.promise;
      events.push('first-end');
      return 'first';
    });
    await firstStarted.promise;
    const second = withSeatUpdateLock(subscriptionId, async () => {
      events.push('second-start');
      return 'second';
    });

    await new Promise(resolve => setImmediate(resolve));
    expect(events).toEqual(['first-start']);

    releaseFirst.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual(['first', 'second']);
    expect(events).toEqual(['first-start', 'first-end', 'second-start']);
  });

  it('holds the Redis lock with an expiring token and releases it after run', async () => {
    const subscriptionId = uniqueSubscriptionId();
    const key = redisLockKey(subscriptionId);
    let heldDuringRun: string | undefined;

    await expect(
      withSeatUpdateLock(subscriptionId, async () => {
        heldDuringRun = redisMock.__store.get(key);
        return 'done';
      })
    ).resolves.toBe('done');

    expect(heldDuringRun).toBeDefined();
    expect(redisMock.__store.has(key)).toBe(false);

    const acquireCall = redisMock.redisClient.eval.mock.calls.find(([script]) =>
      String(script).includes("'SET'")
    );
    expect(acquireCall?.[1]).toEqual([key]);
    expect(acquireCall?.[2]?.[0]).toBe(heldDuringRun);
    expect(Number(acquireCall?.[2]?.[1])).toBeGreaterThan(0);

    const releaseCall = redisMock.redisClient.eval.mock.calls.find(([script]) =>
      String(script).includes("redis.call('DEL'")
    );
    expect(releaseCall?.[1]).toEqual([key]);
    expect(releaseCall?.[2]?.[0]).toBe(heldDuringRun);
  });

  it('does not release a Redis lock now owned by another request', async () => {
    const subscriptionId = uniqueSubscriptionId();
    const key = redisLockKey(subscriptionId);
    const otherOwnerToken = 'other-owner-token';

    await withSeatUpdateLock(subscriptionId, async () => {
      // Simulate this request outliving its TTL and another request acquiring the lock.
      redisMock.__store.set(key, otherOwnerToken);
    });

    expect(redisMock.__store.get(key)).toBe(otherOwnerToken);
  });

  it('releases the Redis lock and the Postgres advisory lock when run throws', async () => {
    const subscriptionId = uniqueSubscriptionId();

    await expect(
      withSeatUpdateLock(subscriptionId, async () => {
        throw new Error('stripe update failed');
      })
    ).rejects.toThrow('stripe update failed');

    expect(redisMock.__store.has(redisLockKey(subscriptionId))).toBe(false);
    const probe = await tryAcquireAdvisoryLock(subscriptionId);
    expect(probe.acquired).toBe(true);
    await probe.release();
  });

  it('holds the Postgres advisory lock across run when Redis acquires the lock', async () => {
    const subscriptionId = uniqueSubscriptionId();
    let lockHeldDuringRun = false;

    await withSeatUpdateLock(subscriptionId, async () => {
      const probe = await tryAcquireAdvisoryLock(subscriptionId);
      lockHeldDuringRun = !probe.acquired;
      await probe.release();
      return 'done';
    });

    expect(lockHeldDuringRun).toBe(true);
    const probe = await tryAcquireAdvisoryLock(subscriptionId);
    expect(probe.acquired).toBe(true);
    await probe.release();
  });

  it('waits on the Postgres advisory lock when Redis is unavailable', async () => {
    const subscriptionId = uniqueSubscriptionId();
    redisMock.getRedisClient.mockRejectedValueOnce(new Error('redis unavailable'));
    await assertWaitsForHeldDbLock(subscriptionId);
  });

  it('waits on the Postgres advisory lock when redis.eval fails', async () => {
    const subscriptionId = uniqueSubscriptionId();
    const evalMock = redisMock.redisClient.eval;
    const originalEval = evalMock.getMockImplementation();
    evalMock.mockImplementation(async (script: string) => {
      if (script.includes("redis.call('DEL'")) return 0;
      throw new Error('redis acquire failed');
    });
    try {
      await assertWaitsForHeldDbLock(subscriptionId);
    } finally {
      if (originalEval) evalMock.mockImplementation(originalEval);
    }
  });

  it('waits on the Postgres advisory lock when redis.eval fails after observing contention', async () => {
    const subscriptionId = uniqueSubscriptionId();
    const evalMock = redisMock.redisClient.eval;
    const originalEval = evalMock.getMockImplementation();
    let acquireCalls = 0;
    evalMock.mockImplementation(async (script: string) => {
      if (script.includes("redis.call('DEL'")) return 0;
      acquireCalls++;
      if (acquireCalls === 1) return 0;
      throw new Error('redis acquire failed while waiting');
    });
    try {
      await assertWaitsForHeldDbLock(subscriptionId);
    } finally {
      if (originalEval) evalMock.mockImplementation(originalEval);
    }
  });

  it('times out instead of running unlocked when the Postgres advisory lock stays held', async () => {
    const subscriptionId = uniqueSubscriptionId();
    redisMock.getRedisClient.mockRejectedValueOnce(new Error('redis unavailable'));
    const holder = await tryAcquireAdvisoryLock(subscriptionId);
    expect(holder.acquired).toBe(true);
    const run = jest.fn(async () => 'done');
    const baseNow = Date.now();
    let nowCalls = 0;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
      nowCalls++;
      return nowCalls === 1 ? baseNow : baseNow + 60_000;
    });
    try {
      await expect(withSeatUpdateLock(subscriptionId, run)).rejects.toThrow(
        'A seat update is already in progress for this subscription. Please try again.'
      );
      expect(run).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
      await holder.release();
    }
  });

  it('times out instead of running when another request holds the Redis lock', async () => {
    const subscriptionId = uniqueSubscriptionId();
    const key = redisLockKey(subscriptionId);
    const otherOwnerToken = 'other-instance-token';
    redisMock.__store.set(key, otherOwnerToken);
    const run = jest.fn(async () => 'done');
    const baseNow = Date.now();
    let nowCalls = 0;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
      nowCalls++;
      return nowCalls === 1 ? baseNow : baseNow + 60_000;
    });
    try {
      await expect(withSeatUpdateLock(subscriptionId, run)).rejects.toThrow(
        'A seat update is already in progress for this subscription. Please try again.'
      );
      expect(run).not.toHaveBeenCalled();
      expect(redisMock.__store.get(key)).toBe(otherOwnerToken);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('bounds a queued in-process call by the shared deadline without wedging later requests', async () => {
    const subscriptionId = uniqueSubscriptionId();
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let runCalls = 0;

    const first = withSeatUpdateLock(subscriptionId, async () => {
      runCalls++;
      firstStarted.resolve();
      await releaseFirst.promise;
      return 'first';
    });
    await firstStarted.promise;

    const baseNow = Date.now();
    let nowCalls = 0;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
      nowCalls++;
      return nowCalls === 1 ? baseNow : baseNow + 60_000;
    });
    try {
      await expect(
        withSeatUpdateLock(subscriptionId, async () => {
          runCalls++;
          return 'second';
        })
      ).rejects.toThrow(
        'A seat update is already in progress for this subscription. Please try again.'
      );
    } finally {
      nowSpy.mockRestore();
    }

    expect(runCalls).toBe(1);
    releaseFirst.resolve();
    await expect(first).resolves.toBe('first');

    await expect(
      withSeatUpdateLock(subscriptionId, async () => {
        runCalls++;
        return 'later';
      })
    ).resolves.toBe('later');
    expect(runCalls).toBe(2);
  });
});
