import { beforeEach, describe, expect, it } from '@jest/globals';
import { after } from 'next/server';
import { getDeferredRedisClient, getRedisClient } from '@kilocode/web-shared/lib/redis';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import {
  AUTO_FREE_STICKY_TTL_SECONDS,
  autoFreeStickyKey,
  readAutoFreeStickyModel,
  rememberAutoFreeStickyModel,
} from './auto-free-stickiness';

jest.mock('next/server', () => ({ after: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { get: jest.fn(), set: jest.fn() };
  const deferredRedisClient = { get: jest.fn(), set: jest.fn() };
  return {
    redisClient,
    deferredRedisClient,
    getRedisClient: jest.fn(async () => redisClient),
    getDeferredRedisClient: jest.fn(async () => deferredRedisClient),
  };
});

const { redisClient, deferredRedisClient } = jest.requireMock<{
  redisClient: RedisClient;
  deferredRedisClient: RedisClient;
}>('@kilocode/web-shared/lib/redis');
const mockedAfter = jest.mocked(after);
const mockedGet = jest.mocked(redisClient.get);
const mockedDeferredSet = jest.mocked(deferredRedisClient.set);

async function runAfterTasks() {
  for (const [task] of mockedAfter.mock.calls) {
    if (typeof task === 'function') await task();
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('autoFreeStickyKey', () => {
  it('separates callers and sessions without exposing either', () => {
    const key = autoFreeStickyKey('task-1', 'user:user-1');
    expect(key).toMatch(/^auto-free:sticky-model:v1:[0-9a-f]{64}$/);
    expect(key).not.toContain('task-1');
    expect(key).not.toContain('user-1');
    expect(autoFreeStickyKey('task-1', 'user:user-1')).toBe(key);
    expect(autoFreeStickyKey('task-1', 'user:user-2')).not.toBe(key);
    expect(autoFreeStickyKey('task-2', 'user:user-1')).not.toBe(key);
  });
});

describe('readAutoFreeStickyModel', () => {
  const key = autoFreeStickyKey('task-1', 'user:user-1');

  it('returns the remembered model from the local client', async () => {
    mockedGet.mockResolvedValue('acme/model:free');
    await expect(readAutoFreeStickyModel(key)).resolves.toBe('acme/model:free');
    expect(mockedGet).toHaveBeenCalledWith(key);
    expect(getDeferredRedisClient).not.toHaveBeenCalled();
  });

  it('returns null on a miss', async () => {
    mockedGet.mockResolvedValue(null);
    await expect(readAutoFreeStickyModel(key)).resolves.toBeNull();
  });

  it('fails open when Redis fails', async () => {
    mockedGet.mockRejectedValue(new Error('boom'));
    await expect(readAutoFreeStickyModel(key)).resolves.toBeNull();
  });

  it('fails open when the client cannot be created', async () => {
    jest.mocked(getRedisClient).mockRejectedValueOnce(new Error('not configured'));
    await expect(readAutoFreeStickyModel(key)).resolves.toBeNull();
  });

  it('fails open after the read deadline', async () => {
    jest.useFakeTimers();
    try {
      mockedGet.mockReturnValue(new Promise(() => {}));
      const read = readAutoFreeStickyModel(key);
      await jest.advanceTimersByTimeAsync(200);
      await expect(read).resolves.toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('rememberAutoFreeStickyModel', () => {
  it('writes through the deferred client after the response with a fresh TTL', async () => {
    const key = autoFreeStickyKey('task-1', 'user:user-1');
    rememberAutoFreeStickyModel({ key, model: 'acme/model:free' });
    expect(mockedDeferredSet).not.toHaveBeenCalled();

    await runAfterTasks();

    expect(mockedDeferredSet).toHaveBeenCalledWith(key, 'acme/model:free', {
      ex: AUTO_FREE_STICKY_TTL_SECONDS,
    });
    expect(AUTO_FREE_STICKY_TTL_SECONDS).toBe(3600);
  });

  it('never throws when the write or the request scope fails', async () => {
    const key = autoFreeStickyKey('task-1', 'user:user-1');
    mockedDeferredSet.mockRejectedValueOnce(new Error('boom'));
    rememberAutoFreeStickyModel({ key, model: 'acme/model:free' });
    await expect(runAfterTasks()).resolves.toBeUndefined();

    mockedAfter.mockImplementationOnce(() => {
      throw new Error('outside request scope');
    });
    expect(() => rememberAutoFreeStickyModel({ key, model: 'acme/model:free' })).not.toThrow();
  });
});
