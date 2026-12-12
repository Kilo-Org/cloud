import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { after } from 'next/server';
import { getDeferredRedisClient, getReplicaReadRedisClient } from '@kilocode/web-shared/lib/redis';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  getPartnerSession,
  hasRecentPartnerUpstreamError,
  PARTNER_UPSTREAM_ERROR_TTL_SECONDS,
  rememberPartnerUpstreamError,
} from './partner-upstream-error-cache';

jest.mock('next/server', () => ({ after: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { exists: jest.fn(), set: jest.fn() };
  return {
    redisClient,
    getRedisClient: jest.fn(async () => {
      throw new Error('session caches use the replica read and deferred clients');
    }),
    getReplicaReadRedisClient: jest.fn(async () => redisClient),
    getDeferredRedisClient: jest.fn(async () => redisClient),
  };
});

const { redisClient } = jest.requireMock<{ redisClient: RedisClient }>(
  '@kilocode/web-shared/lib/redis'
);
const mockedAfter = jest.mocked(after);
const mockedGetReplicaReadRedisClient = jest.mocked(getReplicaReadRedisClient);
const mockedGetDeferredRedisClient = jest.mocked(getDeferredRedisClient);
const mockedExists = jest.mocked(redisClient.exists);
const mockedSet = jest.mocked(redisClient.set);

const session = { userId: 'user-1', partnerId: 'acme/model', sessionId: 'session-1' };

async function runAfterTasks() {
  for (const [task] of mockedAfter.mock.calls) {
    if (typeof task === 'function') await task();
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('getPartnerSession', () => {
  it('identifies the session by the prompt cache key', () => {
    expect(
      getPartnerSession(
        {
          kind: 'responses',
          body: { model: 'acme/model', input: 'hi', prompt_cache_key: 'session-1' },
        },
        null,
        'user-1',
        'acme/model'
      )
    ).toEqual(session);
  });

  it('prefers the task id, from which the gateway derives the upstream prompt cache key', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: { model: 'acme/model', messages: [], prompt_cache_key: 'client-key' },
    };
    expect(getPartnerSession(request, 'task-1', 'user-1', 'acme/model')).toEqual({
      ...session,
      sessionId: 'task-1',
    });
    expect(
      getPartnerSession(
        { kind: 'chat_completions', body: { model: 'acme/model', messages: [] } },
        'task-1',
        'user-1',
        'acme/model'
      )
    ).toEqual({ ...session, sessionId: 'task-1' });
  });

  it.each<[string, GatewayRequest]>([
    ['messages', { kind: 'messages', body: { model: 'm', messages: [], max_tokens: 1 } }],
    ['generateContent', { kind: 'generate_content', body: { model: 'm', contents: [] } }],
  ])('identifies a %s session by the task id', (_name, request) => {
    expect(getPartnerSession(request, 'task-1', 'user-1', 'acme/model')).toEqual({
      ...session,
      sessionId: 'task-1',
    });
  });

  it.each([
    ['no prompt cache key', { kind: 'chat_completions', body: { model: 'm', messages: [] } }],
    [
      'an empty prompt cache key',
      { kind: 'chat_completions', body: { model: 'm', messages: [], prompt_cache_key: '' } },
    ],
    [
      'a messages request without a task id',
      { kind: 'messages', body: { model: 'm', messages: [], max_tokens: 1 } },
    ],
  ] as const)('returns null for %s', (_name, request) => {
    expect(getPartnerSession(request as never, null, 'user-1', 'acme/model')).toBeNull();
  });
});

describe('partner upstream error cache', () => {
  it('writes the session with the TTL after the response, under a hashed key', async () => {
    mockedSet.mockResolvedValue('OK');

    rememberPartnerUpstreamError(session);
    expect(mockedSet).not.toHaveBeenCalled();
    await runAfterTasks();

    expect(mockedSet).toHaveBeenCalledWith(
      expect.stringMatching(/^partner-upstream-error:v1:[0-9a-f]{64}$/),
      '1',
      { ex: PARTNER_UPSTREAM_ERROR_TTL_SECONDS }
    );
    expect(PARTNER_UPSTREAM_ERROR_TTL_SECONDS).toBe(300);
    expect(mockedGetDeferredRedisClient).toHaveBeenCalledTimes(1);
  });

  it('keys each caller, partner and prompt cache key separately', async () => {
    mockedSet.mockResolvedValue('OK');
    rememberPartnerUpstreamError(session);
    rememberPartnerUpstreamError({ ...session, userId: 'user-2' });
    rememberPartnerUpstreamError({ ...session, partnerId: 'acme/other' });
    rememberPartnerUpstreamError({ ...session, sessionId: 'session-2' });
    await runAfterTasks();

    expect(new Set(mockedSet.mock.calls.map(([key]) => key)).size).toBe(4);
  });

  it('restarts the TTL when the session is seen again', async () => {
    mockedExists.mockResolvedValue(1);
    mockedSet.mockResolvedValue('OK');

    await expect(hasRecentPartnerUpstreamError(session)).resolves.toBe(true);
    await runAfterTasks();

    expect(mockedSet).toHaveBeenCalledWith(mockedExists.mock.calls[0]?.[0], '1', {
      ex: PARTNER_UPSTREAM_ERROR_TTL_SECONDS,
    });
  });

  it('writes nothing on a miss', async () => {
    mockedExists.mockResolvedValue(0);

    await expect(hasRecentPartnerUpstreamError(session)).resolves.toBe(false);

    expect(mockedAfter).not.toHaveBeenCalled();
  });

  it('still reports a hit when the refresh cannot be registered', async () => {
    mockedExists.mockResolvedValue(1);
    const outsideRequestScope = () => {
      throw new Error('outside a request scope');
    };
    mockedAfter
      .mockImplementationOnce(outsideRequestScope)
      .mockImplementationOnce(outsideRequestScope);

    await expect(hasRecentPartnerUpstreamError(session)).resolves.toBe(true);
    expect(() => rememberPartnerUpstreamError(session)).not.toThrow();
  });

  it('treats Redis trouble as a miss and a lost write', async () => {
    mockedExists.mockRejectedValue(new Error('timeout'));
    mockedSet.mockRejectedValue(new Error('timeout'));

    await expect(hasRecentPartnerUpstreamError(session)).resolves.toBe(false);
    rememberPartnerUpstreamError(session);
    await expect(runAfterTasks()).resolves.toBeUndefined();
  });

  describe('read deadline', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it.each(['resolves', 'rejects'] as const)(
      'misses at 200 ms when credential acquisition %s late without starting Redis',
      async outcome => {
        const acquisition = Promise.withResolvers<RedisClient>();
        mockedGetReplicaReadRedisClient.mockReturnValueOnce(acquisition.promise);
        const settled = jest.fn();
        const read = hasRecentPartnerUpstreamError(session).then(settled);

        await jest.advanceTimersByTimeAsync(199);
        expect(settled).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledWith(false);

        if (outcome === 'resolves') acquisition.resolve(redisClient);
        else acquisition.reject(new Error('late credential failure'));
        await jest.advanceTimersByTimeAsync(0);
        await read;
        expect(mockedExists).not.toHaveBeenCalled();
        expect(mockedAfter).not.toHaveBeenCalled();
      }
    );

    it.each(['resolves', 'rejects'] as const)(
      'spends only the remaining budget on EXISTS and ignores a command that %s late',
      async outcome => {
        const acquisition = Promise.withResolvers<RedisClient>();
        const command = Promise.withResolvers<number>();
        mockedGetReplicaReadRedisClient.mockReturnValueOnce(acquisition.promise);
        mockedExists.mockReturnValueOnce(command.promise);
        const settled = jest.fn();
        const read = hasRecentPartnerUpstreamError(session).then(settled);

        await jest.advanceTimersByTimeAsync(150);
        acquisition.resolve(redisClient);
        await jest.advanceTimersByTimeAsync(49);
        expect(mockedExists).toHaveBeenCalledTimes(1);
        expect(settled).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledWith(false);

        if (outcome === 'resolves') command.resolve(1);
        else command.reject(new Error('late Redis failure'));
        await jest.advanceTimersByTimeAsync(0);
        await read;
        expect(mockedAfter).not.toHaveBeenCalled();
      }
    );

    it.each(['credentials', 'EXISTS'] as const)(
      'treats late %s as a miss even before the timer callback runs',
      async boundary => {
        const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
        try {
          if (boundary === 'credentials') {
            mockedGetReplicaReadRedisClient.mockImplementationOnce(async () => {
              clock.mockReturnValue(200);
              return redisClient;
            });
          } else {
            mockedExists.mockImplementationOnce(async () => {
              clock.mockReturnValue(200);
              return 1;
            });
          }

          await expect(hasRecentPartnerUpstreamError(session)).resolves.toBe(false);
          expect(mockedExists).toHaveBeenCalledTimes(boundary === 'credentials' ? 0 : 1);
          expect(mockedAfter).not.toHaveBeenCalled();
          expect(jest.getTimerCount()).toBe(0);
        } finally {
          clock.mockRestore();
        }
      }
    );
  });
});
