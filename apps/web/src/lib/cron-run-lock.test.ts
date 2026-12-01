jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { set: jest.fn(), eval: jest.fn() };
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
const setMock = redisClient.set as unknown as jest.Mock;
const evalMock = redisClient.eval as unknown as jest.Mock;

const KEY = 'cron-run-lock:v1:test-cron';

describe('withCronRunLock', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    setMock.mockResolvedValue('OK');
    evalMock.mockResolvedValue(1);
  });

  test('runs while holding the lock, then releases it with its own token', async () => {
    const run = jest.fn(async () => {
      expect(evalMock).not.toHaveBeenCalled();
      return 'done';
    });

    await expect(withCronRunLock('test-cron', 330_000, run)).resolves.toEqual({
      locked: false,
      value: 'done',
    });

    expect(setMock).toHaveBeenCalledWith(KEY, expect.any(String), { nx: true, px: 330_000 });
    const token = setMock.mock.calls[0][1];
    expect(evalMock).toHaveBeenCalledWith(
      expect.stringContaining("redis.call('DEL'"),
      [KEY],
      [token]
    );
  });

  test('does not run, and releases nothing, while another run holds the lock', async () => {
    setMock.mockResolvedValue(null);
    const run = jest.fn();

    await expect(withCronRunLock('test-cron', 330_000, run)).resolves.toEqual({ locked: true });

    expect(run).not.toHaveBeenCalled();
    expect(evalMock).not.toHaveBeenCalled();
  });

  test('releases the lock when the run throws, and rethrows', async () => {
    await expect(
      withCronRunLock('test-cron', 330_000, async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    expect(evalMock).toHaveBeenCalledTimes(1);
  });

  test('a release that fails leaves the result alone, for the TTL to clean up', async () => {
    evalMock.mockRejectedValue(new Error('redis down'));

    await expect(withCronRunLock('test-cron', 330_000, async () => 7)).resolves.toEqual({
      locked: false,
      value: 7,
    });

    expect(warnExceptInTest).toHaveBeenCalledWith(expect.stringContaining('"stage":"release"'));
  });

  test('runs unlocked when Redis is unavailable, and still tries to release', async () => {
    setMock.mockRejectedValue(new Error('redis down'));
    const run = jest.fn(async () => 'done');

    await expect(withCronRunLock('test-cron', 330_000, run)).resolves.toEqual({
      locked: false,
      value: 'done',
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(warnExceptInTest).toHaveBeenCalledWith(expect.stringContaining('"stage":"acquire"'));
    expect(evalMock).toHaveBeenCalledTimes(1);
  });
});
