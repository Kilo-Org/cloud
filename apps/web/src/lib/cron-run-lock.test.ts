jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { eval: jest.fn() };
  return { redisClient, getRedisClient: async () => redisClient };
});
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  warnExceptInTest: jest.fn(),
}));

import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { withCronRunLock } from './cron-run-lock';

const { redisClient } = jest.requireMock<{ redisClient: RedisClient }>(
  '@kilocode/web-shared/lib/redis'
);
const evalMock = redisClient.eval as unknown as jest.Mock;
type Evaluate = (script: string, keys: string[], args: unknown[]) => Promise<unknown>;

const KEY = 'cron-run-lock:v1:test-cron';

let store: Map<string, string>;

/** The two scripts' semantics over an in-memory store; the Lua itself is checked against Redis. */
function fakeEval(script: string, keys: string[], args: unknown[]): Promise<number> {
  const [key] = keys;
  const [token] = args;
  if (script.includes("redis.call('DEL'")) {
    if (store.get(key) !== token) return Promise.resolve(0);
    store.delete(key);
    return Promise.resolve(1);
  }
  const holder = store.get(key);
  if (holder === undefined) store.set(key, String(token));
  return Promise.resolve(holder === undefined || holder === token ? 1 : 0);
}

describe('withCronRunLock', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    store = new Map();
    evalMock.mockImplementation(fakeEval as Evaluate);
  });

  test('runs while holding the lock, then releases it with its own token', async () => {
    const run = jest.fn(async () => {
      expect(store.size).toBe(1);
      return 'done';
    });

    await expect(withCronRunLock('test-cron', 330_000, run)).resolves.toEqual({
      locked: false,
      value: 'done',
    });

    expect(evalMock).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("'NX'"),
      [KEY],
      [expect.any(String), 330_000]
    );
    expect(store.size).toBe(0);
  });

  test('does not run, and leaves the holder alone, while another run holds the lock', async () => {
    store.set(KEY, 'other-run');
    const run = jest.fn();

    await expect(withCronRunLock('test-cron', 330_000, run)).resolves.toEqual({ locked: true });

    expect(run).not.toHaveBeenCalled();
    expect(evalMock).toHaveBeenCalledTimes(1);
    expect(store.get(KEY)).toBe('other-run');
  });

  describe('bounded handoff', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    test('waits for the holder to release, runs once under its own lease and releases it', async () => {
      store.set(KEY, 'other-run');
      const run = jest.fn(async () => {
        expect(store.get(KEY)).toEqual(expect.any(String));
        expect(store.get(KEY)).not.toBe('other-run');
        return 'copied';
      });
      const result = withCronRunLock('test-cron', 100_000, run, { waitMs: 20_000 });
      await jest.advanceTimersByTimeAsync(6_500);
      expect(run).not.toHaveBeenCalled();
      expect(store.get(KEY)).toBe('other-run');
      store.delete(KEY);
      await jest.advanceTimersByTimeAsync(500);
      await expect(result).resolves.toEqual({ locked: false, value: 'copied' });
      expect(run).toHaveBeenCalledTimes(1);
      expect(store.size).toBe(0);
    });

    test('stops at the deadline without disturbing a long-running holder', async () => {
      store.set(KEY, 'other-run');
      const run = jest.fn();
      const result = withCronRunLock('test-cron', 100_000, run, { waitMs: 20_000 });
      await jest.advanceTimersByTimeAsync(20_000);
      await expect(result).resolves.toEqual({ locked: true });
      expect(run).not.toHaveBeenCalled();
      expect(store.get(KEY)).toBe('other-run');
      expect(jest.getTimerCount()).toBe(0);
    });

    test('releases a late acquisition without starting a new run past the deadline', async () => {
      store.set(KEY, 'other-run');
      evalMock.mockImplementationOnce(fakeEval);
      evalMock.mockImplementationOnce(async (...args: Parameters<Evaluate>) => {
        store.delete(KEY);
        const acquired = await fakeEval(...args);
        await new Promise(resolve => setTimeout(resolve, 150));
        return acquired;
      });
      const run = jest.fn();
      const result = withCronRunLock('test-cron', 100_000, run, { waitMs: 1_100 });
      await jest.advanceTimersByTimeAsync(1_150);
      await expect(result).resolves.toEqual({ locked: true });
      expect(run).not.toHaveBeenCalled();
      expect(store.size).toBe(0);
    });

    test.each([false, true])(
      'does not run unlocked after contention if Redis fails (applied: %s)',
      async applied => {
        store.set(KEY, 'other-run');
        evalMock.mockImplementationOnce(fakeEval);
        evalMock.mockImplementationOnce(async (...args: Parameters<Evaluate>) => {
          if (applied) {
            store.delete(KEY);
            await fakeEval(...args);
          }
          throw new Error('lost acquire response');
        });
        const run = jest.fn();
        const result = withCronRunLock('test-cron', 100_000, run, { waitMs: 20_000 });
        await jest.advanceTimersByTimeAsync(1_000);
        await expect(result).resolves.toEqual({ locked: true });
        expect(run).not.toHaveBeenCalled();
        expect(store.get(KEY)).toBe(applied ? undefined : 'other-run');
      }
    );
  });

  test('still runs when the client retried an acquire that Redis had already applied', async () => {
    evalMock.mockImplementationOnce(async (...args: Parameters<Evaluate>) => {
      await fakeEval(...args);
      return fakeEval(...args);
    });
    const run = jest.fn(async () => 'done');

    await expect(withCronRunLock('test-cron', 330_000, run)).resolves.toEqual({
      locked: false,
      value: 'done',
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0);
  });

  test('releases the lock when the run throws, and rethrows', async () => {
    await expect(
      withCronRunLock('test-cron', 330_000, async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    expect(store.size).toBe(0);
  });

  test('a release that fails leaves the result alone, for the TTL to clean up', async () => {
    evalMock.mockImplementationOnce(fakeEval as Evaluate);
    evalMock.mockRejectedValueOnce(new Error('redis down'));

    await expect(withCronRunLock('test-cron', 330_000, async () => 7)).resolves.toEqual({
      locked: false,
      value: 7,
    });

    expect(warnExceptInTest).toHaveBeenCalledWith(expect.stringContaining('"stage":"release"'));
  });

  test('runs unlocked when Redis is unavailable, and still tries to release', async () => {
    evalMock.mockRejectedValue(new Error('redis down'));
    const run = jest.fn(async () => 'done');

    await expect(withCronRunLock('test-cron', 330_000, run)).resolves.toEqual({
      locked: false,
      value: 'done',
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(warnExceptInTest).toHaveBeenCalledWith(expect.stringContaining('"stage":"acquire"'));
    expect(evalMock).toHaveBeenCalledTimes(2);
  });
});
