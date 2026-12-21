import { describe, test, expect, beforeEach } from '@jest/globals';
import * as z from 'zod';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import {
  organizationAIAdoptionLockRedisKey,
  organizationAIAdoptionRedisKey,
} from '@kilocode/web-shared/lib/redis-keys';
import {
  getOrComputeCachedAIAdoption,
  readCachedAIAdoption,
  writeCachedAIAdoption,
} from './ai-adoption-cache';

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { get: jest.fn(), set: jest.fn(), eval: jest.fn() };
  return { redisClient, getRedisClient: async () => redisClient };
});
const { redisClient } = jest.requireMock<{ redisClient: RedisClient }>(
  '@kilocode/web-shared/lib/redis'
);

const schema = z.object({ value: z.number() });
const key = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  startDate: '2026-10-21T10:00:00.000Z',
  endDate: '2026-11-20T11:00:00.000Z',
};
const cacheKey = organizationAIAdoptionRedisKey(key);
const lockKey = organizationAIAdoptionLockRedisKey(key);

type SetOptions = { ex?: number; nx?: boolean; px?: number };
type SetImpl = (redisKey: string, value: string, options?: SetOptions) => Promise<'OK' | null>;

function createSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => {
    resolve = () => res();
  });
  return { promise, resolve };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('AI adoption cache', () => {
  let store: Map<string, string>;

  function deferLockContention() {
    const contended = createSignal();
    const setMock = redisClient.set as unknown as jest.Mock;
    const baseSet = setMock.getMockImplementation() as unknown as SetImpl;
    setMock.mockImplementation(async (redisKey, value, options) => {
      const result = await baseSet(redisKey, value, options);
      if (redisKey === lockKey && options?.nx === true && result === null) {
        contended.resolve();
      }
      return result;
    });
    return contended.promise;
  }

  beforeEach(() => {
    jest.resetAllMocks();
    store = new Map();
    const expiresAt = new Map<string, number>();
    const purgeIfExpired = (redisKey: string) => {
      const expires = expiresAt.get(redisKey);
      if (expires !== undefined && expires <= Date.now()) {
        store.delete(redisKey);
        expiresAt.delete(redisKey);
      }
    };
    const getMock = redisClient.get as unknown as jest.Mock;
    getMock.mockImplementation(async (redisKey: string) => {
      purgeIfExpired(redisKey);
      return store.get(redisKey) ?? null;
    });
    const setMock = redisClient.set as unknown as jest.Mock;
    setMock.mockImplementation(
      async (
        redisKey: string,
        value: string,
        options?: { ex?: number; nx?: boolean; px?: number }
      ) => {
        purgeIfExpired(redisKey);
        if (options?.nx && store.has(redisKey)) return null;
        store.set(redisKey, value);
        if (options?.px !== undefined) expiresAt.set(redisKey, Date.now() + options.px);
        else expiresAt.delete(redisKey);
        return 'OK';
      }
    );
    const evalMock = redisClient.eval as unknown as jest.Mock;
    evalMock.mockImplementation(async (script: unknown, keys: unknown, args: unknown) => {
      const [redisKey] = keys as string[];
      const [token, ttl] = args as string[];
      if (!redisKey) return 0;
      purgeIfExpired(redisKey);
      if (store.get(redisKey) !== token) return 0;
      if (typeof script === 'string' && script.includes('PEXPIRE')) {
        expiresAt.set(redisKey, Date.now() + Number(ttl));
        return 1;
      }
      store.delete(redisKey);
      expiresAt.delete(redisKey);
      return 1;
    });
  });

  test('keys differ by organization and by range', () => {
    const base = organizationAIAdoptionRedisKey(key);
    expect(organizationAIAdoptionRedisKey({ ...key, organizationId: 'other' })).not.toBe(base);
    expect(
      organizationAIAdoptionRedisKey({ ...key, startDate: '2026-10-22T10:00:00.000Z' })
    ).not.toBe(base);
    expect(
      organizationAIAdoptionRedisKey({ ...key, endDate: '2026-11-20T12:00:00.000Z' })
    ).not.toBe(base);
  });

  test('writes JSON under the key with a one hour expiry', async () => {
    await writeCachedAIAdoption(key, { value: 1 });

    expect(redisClient.set).toHaveBeenCalledWith(cacheKey, JSON.stringify({ value: 1 }), {
      ex: 3600,
    });
  });

  test('returns a valid cached value', async () => {
    jest.mocked(redisClient.get).mockResolvedValueOnce(JSON.stringify({ value: 2 }));

    await expect(readCachedAIAdoption(key, schema)).resolves.toEqual({ value: 2 });
  });

  test.each([null, 'not json', JSON.stringify({ value: 'x' })])(
    'misses on an absent or invalid entry: %s',
    async cached => {
      jest.mocked(redisClient.get).mockResolvedValueOnce(cached);

      await expect(readCachedAIAdoption(key, schema)).resolves.toBeNull();
    }
  );

  test('fails open when Redis errors', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.mocked(redisClient.get).mockRejectedValueOnce(new Error('down'));
    jest.mocked(redisClient.set).mockRejectedValueOnce(new Error('down'));

    await expect(readCachedAIAdoption(key, schema)).resolves.toBeNull();
    await expect(writeCachedAIAdoption(key, { value: 1 })).resolves.toBeUndefined();
  });

  test('single-flights concurrent cache misses so compute runs once', async () => {
    const computeStarted = createSignal();
    const computed = createDeferred<{ value: number }>();
    const compute = jest.fn(() => {
      computeStarted.resolve();
      return computed.promise;
    });
    const waitedOnLock = deferLockContention();
    const options = { pollIntervalMs: 1, waitBudgetMs: 200, pollMaxMs: 5 };

    const first = getOrComputeCachedAIAdoption(key, schema, compute, options);
    const second = getOrComputeCachedAIAdoption(key, schema, compute, options);

    await computeStarted.promise;
    await waitedOnLock;
    expect(compute).toHaveBeenCalledTimes(1);

    computed.resolve({ value: 7 });

    await expect(Promise.all([first, second])).resolves.toEqual([{ value: 7 }, { value: 7 }]);
    expect(compute).toHaveBeenCalledTimes(1);
    expect(store.has(cacheKey)).toBe(true);
    expect(store.has(lockKey)).toBe(false);
  });

  test('rechecks the cache after acquiring the lock before computing', async () => {
    const compute = jest.fn(async () => ({ value: 9 }));
    jest
      .mocked(redisClient.get)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(JSON.stringify({ value: 3 }));

    const result = await getOrComputeCachedAIAdoption(key, schema, compute);

    expect(result).toEqual({ value: 3 });
    expect(compute).not.toHaveBeenCalled();
    expect(store.has(lockKey)).toBe(false);
  });

  test('acquires the lock with a 15s TTL', async () => {
    const compute = jest.fn(async () => ({ value: 8 }));

    await getOrComputeCachedAIAdoption(key, schema, compute);

    expect(redisClient.set).toHaveBeenCalledWith(lockKey, expect.any(String), {
      nx: true,
      px: 15_000,
    });
  });

  test('releases only its own lock token when compute throws', async () => {
    const compute = jest.fn(async () => {
      throw new Error('boom');
    });

    await expect(getOrComputeCachedAIAdoption(key, schema, compute)).rejects.toThrow('boom');

    const setMock = redisClient.set as unknown as jest.Mock;
    const ownerToken = setMock.mock.calls.find(([, , options]) => options?.nx === true)?.[1];
    expect(ownerToken).toEqual(expect.any(String));
    expect(redisClient.eval).toHaveBeenCalledWith(expect.any(String), [lockKey], [ownerToken]);
    expect(store.has(lockKey)).toBe(false);
  });

  test('renews the lock while compute outlives the lease', async () => {
    const computeStarted = createSignal();
    const computed = createDeferred<{ value: number }>();
    const compute = jest.fn(() => {
      computeStarted.resolve();
      return computed.promise;
    });
    const renewed = createSignal();
    const evalMock = redisClient.eval as unknown as jest.Mock;
    const baseEval = evalMock.getMockImplementation() as unknown as (
      script: unknown,
      keys: unknown,
      args: unknown
    ) => Promise<number>;
    evalMock.mockImplementation(async (script: unknown, keys: unknown, args: unknown) => {
      const result = await baseEval(script, keys, args);
      if (typeof script === 'string' && script.includes('PEXPIRE')) renewed.resolve();
      return result;
    });

    const result = getOrComputeCachedAIAdoption(key, schema, compute, {
      lockTtlMs: 200,
      lockRenewMs: 20,
    });
    await computeStarted.promise;
    await renewed.promise;
    await new Promise(resolve => setTimeout(resolve, 300));

    await expect(redisClient.get(lockKey)).resolves.toEqual(expect.any(String));
    expect(compute).toHaveBeenCalledTimes(1);
    computed.resolve({ value: 11 });
    await expect(result).resolves.toEqual({ value: 11 });
    expect(store.has(lockKey)).toBe(false);
    expect(store.get(cacheKey)).toBe(JSON.stringify({ value: 11 }));
  });

  test('releases a possibly-acquired lock after an ambiguous acquire failure', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    let ownerToken: string | undefined;
    const setMock = redisClient.set as unknown as jest.Mock;
    const baseSet = setMock.getMockImplementation() as unknown as SetImpl;
    setMock.mockImplementation(async (redisKey, value, options) => {
      if (redisKey === lockKey && options?.nx === true) {
        ownerToken = value;
        store.set(redisKey, value);
        throw new Error('socket timeout');
      }
      return baseSet(redisKey, value, options);
    });
    const compute = jest.fn(async () => ({ value: 12 }));

    const result = await getOrComputeCachedAIAdoption(key, schema, compute);

    expect(result).toEqual({ value: 12 });
    expect(compute).toHaveBeenCalledTimes(1);
    expect(ownerToken).toEqual(expect.any(String));
    expect(redisClient.eval).toHaveBeenCalledWith(expect.any(String), [lockKey], [ownerToken]);
    expect(store.has(lockKey)).toBe(false);
    expect(store.get(cacheKey)).toBe(JSON.stringify({ value: 12 }));
  });

  test('leaves a newer owner lock intact when its token was superseded', async () => {
    let ownerToken: string | undefined;
    const compute = jest.fn(async () => {
      ownerToken = store.get(lockKey);
      store.set(lockKey, 'newer-owner');
      return { value: 6 };
    });

    await expect(getOrComputeCachedAIAdoption(key, schema, compute)).resolves.toEqual({
      value: 6,
    });

    expect(ownerToken).toEqual(expect.any(String));
    expect(ownerToken).not.toBe('newer-owner');
    expect(redisClient.eval).toHaveBeenCalledWith(expect.any(String), [lockKey], [ownerToken]);
    expect(store.get(lockKey)).toBe('newer-owner');
  });

  test.each([
    ['throws without caching', 'throw'],
    ['returns an uncacheable value', 'uncacheable'],
  ] as const)('waiter takes over the lock when the owner %s', async (_description, mode) => {
    const ownerStarted = createSignal();
    const ownerMayFail = createSignal();
    const waiterContended = deferLockContention();
    let waiterComputedWithLock = false;
    let computeCalls = 0;
    const compute = jest.fn(async () => {
      computeCalls++;
      if (computeCalls === 1) {
        ownerStarted.resolve();
        await ownerMayFail.promise;
        if (mode === 'throw') throw new Error('owner failed');
        return { value: 1 };
      }
      waiterComputedWithLock = store.has(lockKey);
      return { value: 2 };
    });
    const options = {
      shouldCache: (value: { value: number }) => value.value > 1,
      pollIntervalMs: 1,
      waitBudgetMs: 500,
      pollMaxMs: 5,
    };

    const ownerOutcome = getOrComputeCachedAIAdoption(key, schema, compute, options).then(
      value => ({ value }),
      (error: unknown) => ({ error })
    );
    await ownerStarted.promise;
    const waiter = getOrComputeCachedAIAdoption(key, schema, compute, options);
    await waiterContended;
    ownerMayFail.resolve();

    if (mode === 'throw') {
      await expect(ownerOutcome).resolves.toEqual({ error: expect.any(Error) });
    } else {
      await expect(ownerOutcome).resolves.toEqual({ value: { value: 1 } });
    }
    await expect(waiter).resolves.toEqual({ value: 2 });
    expect(computeCalls).toBe(2);
    expect(waiterComputedWithLock).toBe(true);
    expect(store.get(cacheKey)).toBe(JSON.stringify({ value: 2 }));
    expect(store.has(lockKey)).toBe(false);
  });

  test('fails open to compute when the wait budget expires', async () => {
    store.set(lockKey, 'another-owner');
    const compute = jest.fn(async () => ({ value: 4 }));

    const result = await getOrComputeCachedAIAdoption(key, schema, compute, {
      waitBudgetMs: 12,
      pollIntervalMs: 2,
      pollMaxMs: 4,
    });

    expect(result).toEqual({ value: 4 });
    expect(compute).toHaveBeenCalledTimes(1);
    expect(store.get(lockKey)).toBe('another-owner');
    expect(redisClient.eval).not.toHaveBeenCalled();
  });

  test('fails open to compute when Redis is unavailable', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.mocked(redisClient.get).mockRejectedValue(new Error('down'));
    const setMock = redisClient.set as unknown as jest.Mock;
    setMock.mockRejectedValue(new Error('down'));
    const compute = jest.fn(async () => ({ value: 5 }));

    const result = await getOrComputeCachedAIAdoption(key, schema, compute);

    expect(result).toEqual({ value: 5 });
    expect(compute).toHaveBeenCalledTimes(1);
    expect(setMock).not.toHaveBeenCalledWith(lockKey, expect.any(String), {
      nx: true,
      px: 15_000,
    });
  });

  test('treats an unparseable cached payload as a miss and still locks', async () => {
    store.set(cacheKey, 'not json');
    const compute = jest.fn(async () => ({ value: 6 }));

    const result = await getOrComputeCachedAIAdoption(key, schema, compute);

    expect(result).toEqual({ value: 6 });
    expect(compute).toHaveBeenCalledTimes(1);
    expect(redisClient.set).toHaveBeenCalledWith(lockKey, expect.any(String), {
      nx: true,
      px: 15_000,
    });
  });

  test('does not cache values rejected by shouldCache', async () => {
    const degradedSchema = z.object({ value: z.number(), unavailable: z.boolean() });
    const compute = jest.fn(async () => ({ value: 1, unavailable: true }));

    const result = await getOrComputeCachedAIAdoption(key, degradedSchema, compute, {
      shouldCache: value => !value.unavailable,
    });

    expect(result).toEqual({ value: 1, unavailable: true });
    expect(store.has(cacheKey)).toBe(false);
    expect(store.has(lockKey)).toBe(false);
  });
});
