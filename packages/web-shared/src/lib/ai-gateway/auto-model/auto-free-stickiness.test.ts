import { beforeEach, describe, expect, it } from '@jest/globals';
import { after } from 'next/server';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import {
  AUTO_FREE_STICKY_TTL_SECONDS,
  autoFreeStickyKey,
  createAutoFreeStreamObserver,
  forgetAutoFreeStickyModel,
  readAutoFreeStickyModel,
  recordAutoFreeAnswer,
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

async function finishResponse() {
  expect(mockedAfter).toHaveBeenCalledTimes(1);
  const [task] = mockedAfter.mock.calls[0] ?? [];
  if (typeof task !== 'function') throw new Error('Expected a deferred cache write');
  await task();
}

describe('recordAutoFreeAnswer', () => {
  const key = autoFreeStickyKey('task-1');
  const model = 'acme/model:free';

  function startAnswer(signal = new AbortController().signal) {
    const observer = createAutoFreeStreamObserver(signal);
    recordAutoFreeAnswer({ key, model }, observer);
    return observer;
  }

  it('stores the model after the response with a fresh TTL', async () => {
    startAnswer();
    expect(mockedSet).not.toHaveBeenCalled();
    await finishResponse();
    expect(mockedSet).toHaveBeenCalledWith(key, model, {
      ex: AUTO_FREE_STICKY_TTL_SECONDS,
    });
    expect(AUTO_FREE_STICKY_TTL_SECONDS).toBe(3600);
  });

  it.each([{ code: 500 }, { type: 'overloaded_error' }, { message: 'failed' }, undefined])(
    'only evicts the failed model after an in-stream error: %p',
    async error => {
      const observer = startAnswer();
      observer.onError(error);
      observer.onCancel();
      await finishResponse();
      expect(mockedSet).not.toHaveBeenCalled();
      expect(deferredRedisClient.eval).toHaveBeenCalledWith(expect.any(String), [key], [model]);
    }
  );

  it.each([
    { code: 429 },
    { code: '429' },
    { code: 'rate_limit_exceeded' },
    { type: 'rate_limit_error' },
    { status: 'RESOURCE_EXHAUSTED' },
  ])('leaves the pin and TTL alone on an in-stream rate limit: %p', async error => {
    const observer = startAnswer();
    observer.onError(error);
    observer.onReadError();
    await finishResponse();
    expect(mockedSet).not.toHaveBeenCalled();
    expect(deferredRedisClient.eval).not.toHaveBeenCalled();
  });

  it('evicts on an upstream read failure', async () => {
    startAnswer().onReadError();
    await finishResponse();
    expect(mockedSet).not.toHaveBeenCalled();
    expect(deferredRedisClient.eval).toHaveBeenCalledWith(expect.any(String), [key], [model]);
  });

  it.each(['cancel', 'abort'])('does not change the pin on client %s', async kind => {
    const abort = new AbortController();
    const observer = startAnswer(abort.signal);
    if (kind === 'cancel') observer.onCancel();
    else abort.abort();
    observer.onReadError();
    await finishResponse();
    expect(mockedSet).not.toHaveBeenCalled();
    expect(deferredRedisClient.eval).not.toHaveBeenCalled();
  });
});

describe('forgetAutoFreeStickyModel', () => {
  it('schedules a conditional delete for the failed model after the response', async () => {
    const key = autoFreeStickyKey('task-1');
    forgetAutoFreeStickyModel({ key, model: 'acme/model:free' });
    expect(deferredRedisClient.eval).not.toHaveBeenCalled();

    await finishResponse();

    expect(deferredRedisClient.eval).toHaveBeenCalledWith(
      expect.any(String),
      [key],
      ['acme/model:free']
    );
  });
});
