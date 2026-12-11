import { beforeEach, describe, expect, it } from '@jest/globals';
import { after } from 'next/server';
import { getDeferredRedisClient, getReplicaReadRedisClient } from '@kilocode/web-shared/lib/redis';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  gatewaySessionId,
  readSessionCache,
  sessionCacheDigest,
  writeSessionCacheAfterResponse,
} from './session-cache';

jest.mock('next/server', () => ({ after: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const replicaReadClient = { name: 'replica-read' };
  const deferredClient = { name: 'deferred' };
  return {
    replicaReadClient,
    deferredClient,
    getRedisClient: jest.fn(async () => {
      throw new Error('session caches use the replica read and deferred clients');
    }),
    getReplicaReadRedisClient: jest.fn(async () => replicaReadClient),
    getDeferredRedisClient: jest.fn(async () => deferredClient),
  };
});

const { replicaReadClient, deferredClient } = jest.requireMock<{
  replicaReadClient: RedisClient;
  deferredClient: RedisClient;
}>('@kilocode/web-shared/lib/redis');
const mockedAfter = jest.mocked(after);

async function runAfterTasks() {
  for (const [task] of mockedAfter.mock.calls) {
    if (typeof task === 'function') await task();
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('gatewaySessionId', () => {
  const chat = (promptCacheKey?: string): GatewayRequest => ({
    kind: 'chat_completions',
    body: {
      model: 'm',
      messages: [],
      ...(promptCacheKey === undefined ? {} : { prompt_cache_key: promptCacheKey }),
    },
  });

  it('prefers the task id over the client prompt cache key', () => {
    expect(gatewaySessionId(chat('client-key'), 'task-1')).toBe('task-1');
  });

  it('falls back to the client prompt cache key', () => {
    expect(gatewaySessionId(chat('client-key'), null)).toBe('client-key');
  });

  it.each([
    ['no key', chat()],
    ['an empty key', chat('')],
  ])('returns null without a task id and with %s', (_, request) => {
    expect(gatewaySessionId(request, null)).toBeNull();
  });

  it('uses only the task id for messages requests', () => {
    const request: GatewayRequest = {
      kind: 'messages',
      body: { model: 'm', messages: [], max_tokens: 1 },
    };
    expect(gatewaySessionId(request, 'task-1')).toBe('task-1');
    expect(gatewaySessionId(request, null)).toBeNull();
  });
});

describe('sessionCacheDigest', () => {
  it('is a stable hex digest that keeps part boundaries', () => {
    expect(sessionCacheDigest(['a', 'b'])).toMatch(/^[0-9a-f]{64}$/);
    expect(sessionCacheDigest(['a', 'b'])).toBe(sessionCacheDigest(['a', 'b']));
    expect(sessionCacheDigest(['a:b'])).not.toBe(sessionCacheDigest(['a', 'b']));
  });
});

describe('readSessionCache', () => {
  it('runs the command on the replica read client', async () => {
    const command = jest.fn(async (_redis: RedisClient) => 'hit');
    await expect(readSessionCache('test-cache', command, 'miss')).resolves.toBe('hit');
    expect(command).toHaveBeenCalledWith(replicaReadClient);
  });

  it('misses when the command or the client fails', async () => {
    await expect(
      readSessionCache('test-cache', async () => Promise.reject(new Error('boom')), 'miss')
    ).resolves.toBe('miss');

    jest.mocked(getReplicaReadRedisClient).mockRejectedValueOnce(new Error('not configured'));
    await expect(readSessionCache('test-cache', async () => 'hit', 'miss')).resolves.toBe('miss');
    expect(console.warn).toHaveBeenCalledWith('[test-cache] read failed', 'Error');
  });

  describe('deadline', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('misses at 200 ms and never starts a command after a late client', async () => {
      const acquisition = Promise.withResolvers<RedisClient>();
      jest.mocked(getReplicaReadRedisClient).mockReturnValueOnce(acquisition.promise);
      const command = jest.fn(async () => 'hit');
      const settled = jest.fn();
      const read = readSessionCache('test-cache', command, 'miss').then(settled);

      await jest.advanceTimersByTimeAsync(199);
      expect(settled).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith('miss');

      acquisition.resolve(replicaReadClient);
      await jest.advanceTimersByTimeAsync(0);
      await read;
      expect(command).not.toHaveBeenCalled();
    });

    it('misses at 200 ms when the command hangs', async () => {
      const settled = jest.fn();
      const read = readSessionCache('test-cache', () => new Promise<string>(() => {}), 'miss').then(
        settled
      );

      await jest.advanceTimersByTimeAsync(200);
      await read;
      expect(settled).toHaveBeenCalledWith('miss');
      expect(jest.getTimerCount()).toBe(0);
    });
  });
});

describe('writeSessionCacheAfterResponse', () => {
  it('runs the command on the deferred client after the response', async () => {
    const command = jest.fn(async (_redis: RedisClient) => 'OK');
    writeSessionCacheAfterResponse('test-cache', command);
    expect(command).not.toHaveBeenCalled();

    await runAfterTasks();

    expect(command).toHaveBeenCalledWith(deferredClient);
    expect(getDeferredRedisClient).toHaveBeenCalledTimes(1);
  });

  it('never throws when the write or the request scope fails', async () => {
    writeSessionCacheAfterResponse('test-cache', async () => Promise.reject(new Error('boom')));
    await expect(runAfterTasks()).resolves.toBeUndefined();

    mockedAfter.mockImplementationOnce(() => {
      throw new Error('outside request scope');
    });
    expect(() => writeSessionCacheAfterResponse('test-cache', async () => 'OK')).not.toThrow();
  });
});
