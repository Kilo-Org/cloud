import { beforeEach, describe, expect, it } from '@jest/globals';
import { after } from 'next/server';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import {
  AUTO_FREE_STICKY_TTL_SECONDS,
  autoFreeStickyKey,
  forgetAutoFreeStickyModel,
  readAutoFreeStickyModel,
  rememberAutoFreeStickyModel,
} from './auto-free-stickiness';

jest.mock('next/server', () => ({ after: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const replicaReadClient = { get: jest.fn() };
  const deferredRedisClient = { set: jest.fn(), eval: jest.fn() };
  return {
    replicaReadClient,
    deferredRedisClient,
    getReplicaReadRedisClient: jest.fn(async () => replicaReadClient),
    getDeferredRedisClient: jest.fn(async () => deferredRedisClient),
  };
});

const { replicaReadClient, deferredRedisClient } = jest.requireMock<{
  replicaReadClient: RedisClient;
  deferredRedisClient: RedisClient;
}>('@kilocode/web-shared/lib/redis');
const mockedAfter = jest.mocked(after);
const mockedGet = jest.mocked(replicaReadClient.get);
const mockedSet = jest.mocked(deferredRedisClient.set);

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('autoFreeStickyKey', () => {
  it('separates routing identities without exposing them', () => {
    const key = autoFreeStickyKey('task-1');
    expect(key).toMatch(/^auto-free:sticky-model:v1:[0-9a-f]{64}$/);
    expect(key).not.toContain('task-1');
    expect(autoFreeStickyKey('task-1')).toBe(key);
    expect(autoFreeStickyKey('task-2')).not.toBe(key);
  });
});

describe('readAutoFreeStickyModel', () => {
  const key = autoFreeStickyKey('task-1');

  it('returns the remembered model', async () => {
    mockedGet.mockResolvedValue('acme/model:free');
    await expect(readAutoFreeStickyModel(key)).resolves.toBe('acme/model:free');
    expect(mockedGet).toHaveBeenCalledWith(key);
  });

  it.each([null, ''])('returns null for %p', async stored => {
    mockedGet.mockResolvedValue(stored);
    await expect(readAutoFreeStickyModel(key)).resolves.toBeNull();
  });

  it('returns null when Redis fails', async () => {
    mockedGet.mockRejectedValue(new Error('boom'));
    await expect(readAutoFreeStickyModel(key)).resolves.toBeNull();
  });
});

describe('rememberAutoFreeStickyModel', () => {
  it('stores the model after the response with a fresh TTL', async () => {
    const key = autoFreeStickyKey('task-1');
    rememberAutoFreeStickyModel({ key, model: 'acme/model:free' });
    expect(mockedSet).not.toHaveBeenCalled();

    const [task] = mockedAfter.mock.calls[0] ?? [];
    if (typeof task === 'function') await task();

    expect(mockedSet).toHaveBeenCalledWith(key, 'acme/model:free', {
      ex: AUTO_FREE_STICKY_TTL_SECONDS,
    });
    expect(AUTO_FREE_STICKY_TTL_SECONDS).toBe(3600);
  });
});

describe('forgetAutoFreeStickyModel', () => {
  it('schedules a conditional delete for the failed model after the response', async () => {
    const key = autoFreeStickyKey('task-1');
    forgetAutoFreeStickyModel({ key, model: 'acme/model:free' });
    expect(deferredRedisClient.eval).not.toHaveBeenCalled();

    const [task] = mockedAfter.mock.calls[0] ?? [];
    if (typeof task === 'function') await task();

    expect(deferredRedisClient.eval).toHaveBeenCalledWith(
      expect.any(String),
      [key],
      ['acme/model:free']
    );
  });
});
