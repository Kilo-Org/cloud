jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = {
    incr: jest.fn(),
    expire: jest.fn(),
    multi: jest.fn(),
  };
  return { redisClient, getRedisClient: async () => redisClient };
});

import { createHash } from 'node:crypto';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import { fixedWindowRateLimitRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { isSessionStartRateLimited } from './session-start-rate-limit';

const { redisClient } = jest.requireMock<{ redisClient: RedisClient }>(
  '@kilocode/web-shared/lib/redis'
);
const mockIncr = jest.mocked(redisClient.incr);
const mockExpire = jest.mocked(redisClient.expire);
const mockMulti = jest.mocked(redisClient.multi);

function installTransaction(exec: () => Promise<unknown>) {
  const result = { incr: jest.fn(), expire: jest.fn() };
  const chain = {
    incr: (key: string) => {
      result.incr(key);
      return chain;
    },
    expire: (key: string, seconds: number) => {
      result.expire(key, seconds);
      return chain;
    },
    exec: () => exec(),
  };
  mockMulti.mockReturnValue(chain as never);
  return result;
}

const input = {
  keyPrefix: 'review-session-start',
  ownerScope: 'personal',
  userId: 'user-1',
  limit: 2,
  windowSeconds: 60,
};

describe('isSessionStartRateLimited', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('increments and expires the shared fixed-window key in one transaction and allows counts within the limit', async () => {
    const transaction = installTransaction(async () => [2, 1]);

    await expect(isSessionStartRateLimited(input)).resolves.toBe(false);

    const digest = createHash('sha256')
      .update(JSON.stringify([input.ownerScope, input.userId]))
      .digest('hex');
    const expectedKey = fixedWindowRateLimitRedisKey(
      input.keyPrefix,
      digest,
      Math.floor(Date.now() / 60_000)
    );
    expect(mockMulti).toHaveBeenCalledTimes(1);
    expect(transaction.incr).toHaveBeenCalledWith(expectedKey);
    expect(transaction.expire).toHaveBeenCalledWith(expectedKey, 120);
    expect(mockIncr).not.toHaveBeenCalled();
    expect(mockExpire).not.toHaveBeenCalled();
  });

  test('limits the actor when the incremented count exceeds the limit', async () => {
    installTransaction(async () => [3, 1]);

    await expect(isSessionStartRateLimited(input)).resolves.toBe(true);
  });

  test.each([
    ['exec rejects', () => Promise.reject(new Error('redis unavailable'))],
    ['result is missing', () => Promise.resolve(null)],
    ['count is missing', () => Promise.resolve([])],
  ])('fails open when %s', async (_name, exec) => {
    installTransaction(exec);

    await expect(isSessionStartRateLimited(input)).resolves.toBe(false);
  });
});
