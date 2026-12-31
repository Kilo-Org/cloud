import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { after } from 'next/server';
import { getDeferredRedisClient, getReplicaReadRedisClient } from '@kilocode/web-shared/lib/redis';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import {
  FREE_MODEL_UPSTREAM_ERROR_TTL_SECONDS,
  getCoolingDownFreeModels,
  isFreeGatewayRoute,
  isFreeModelUpstreamCoolingDown,
  rememberFreeModelUpstreamError,
} from './free-model-upstream-error-cache';

jest.mock('next/server', () => ({ after: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const replicaReadClient = { exists: jest.fn(), mget: jest.fn() };
  const deferredRedisClient = { set: jest.fn() };
  return {
    replicaReadClient,
    deferredRedisClient,
    getRedisClient: jest.fn(async () => {
      throw new Error('cooldowns use the replica read and deferred clients');
    }),
    getReplicaReadRedisClient: jest.fn(async () => replicaReadClient),
    getDeferredRedisClient: jest.fn(async () => deferredRedisClient),
  };
});

const { replicaReadClient, deferredRedisClient } = jest.requireMock<{
  replicaReadClient: RedisClient;
  deferredRedisClient: RedisClient;
}>('@kilocode/web-shared/lib/redis');
const mockedAfter = jest.mocked(after);
const mockedGetReplicaReadRedisClient = jest.mocked(getReplicaReadRedisClient);
const mockedGetDeferredRedisClient = jest.mocked(getDeferredRedisClient);
const mockedExists = jest.mocked(replicaReadClient.exists);
const mockedMget = jest.mocked(replicaReadClient.mget);
const mockedSet = jest.mocked(deferredRedisClient.set);

async function runAfterTasks() {
  for (const [task] of mockedAfter.mock.calls) {
    if (typeof task === 'function') await task();
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('isFreeGatewayRoute', () => {
  it.each(['openrouter', 'vercel'] as const)('accepts the %s gateway', gateway => {
    expect(isFreeGatewayRoute('vendor/model:free', gateway)).toBe(true);
  });

  it.each(['custom', 'custom-public', 'partner', 'direct-byok'] as const)(
    'rejects the %s route',
    providerType => {
      expect(isFreeGatewayRoute('vendor/model:free', providerType)).toBe(false);
    }
  );
});

describe('rememberFreeModelUpstreamError', () => {
  it('writes the cooldown after the response with a short TTL under a hashed key', async () => {
    mockedSet.mockResolvedValue('OK');

    rememberFreeModelUpstreamError('Vendor/Model:free', 'openrouter');
    expect(mockedSet).not.toHaveBeenCalled();
    await runAfterTasks();

    expect(mockedSet).toHaveBeenCalledWith(
      expect.stringMatching(/^free-model-upstream-error:v1:[0-9a-f]{64}$/),
      '1',
      { ex: FREE_MODEL_UPSTREAM_ERROR_TTL_SECONDS }
    );
    expect(FREE_MODEL_UPSTREAM_ERROR_TTL_SECONDS).toBe(60);
    expect(mockedGetDeferredRedisClient).toHaveBeenCalledTimes(1);
  });

  it('keys the model and gateway separately without exposing the model id', async () => {
    mockedSet.mockResolvedValue('OK');
    rememberFreeModelUpstreamError('vendor/model:free', 'openrouter');
    rememberFreeModelUpstreamError('vendor/model:free', 'vercel');
    rememberFreeModelUpstreamError('vendor/other:free', 'openrouter');
    await runAfterTasks();

    const keys = mockedSet.mock.calls.map(([key]) => key);
    expect(new Set(keys).size).toBe(3);
    expect(keys.join(' ')).not.toContain('vendor/model');
  });

  it.each([
    ['', 'openrouter'],
    ['vendor/model:free', 'custom'],
    ['vendor/model:free', 'partner'],
  ] as const)('writes nothing for %s on %s', (model, providerType) => {
    rememberFreeModelUpstreamError(model, providerType);
    expect(mockedAfter).not.toHaveBeenCalled();
  });

  it('treats a lost write as non-fatal', async () => {
    mockedSet.mockRejectedValue(new Error('redis down'));

    rememberFreeModelUpstreamError('vendor/model:free', 'openrouter');
    await expect(runAfterTasks()).resolves.toBeUndefined();
  });
});

describe('isFreeModelUpstreamCoolingDown', () => {
  it('reports an active cooldown without extending its TTL', async () => {
    mockedExists.mockResolvedValue(1);

    await expect(isFreeModelUpstreamCoolingDown('Vendor/Model:free', 'openrouter')).resolves.toBe(
      true
    );

    expect(mockedExists).toHaveBeenCalledWith(
      expect.stringMatching(/^free-model-upstream-error:v1:[0-9a-f]{64}$/)
    );
    expect(mockedSet).not.toHaveBeenCalled();
    expect(mockedAfter).not.toHaveBeenCalled();
  });

  it('reports a miss when the key is absent', async () => {
    mockedExists.mockResolvedValue(0);

    await expect(isFreeModelUpstreamCoolingDown('vendor/model:free', 'vercel')).resolves.toBe(
      false
    );
  });

  it.each(['custom', 'direct-byok'] as const)(
    'skips Redis for the %s route',
    async providerType => {
      await expect(isFreeModelUpstreamCoolingDown('vendor/model:free', providerType)).resolves.toBe(
        false
      );
      expect(mockedGetReplicaReadRedisClient).not.toHaveBeenCalled();
    }
  );

  it('treats Redis trouble as a miss', async () => {
    mockedExists.mockRejectedValue(new Error('redis down'));

    await expect(isFreeModelUpstreamCoolingDown('vendor/model:free', 'openrouter')).resolves.toBe(
      false
    );
  });
});

describe('getCoolingDownFreeModels', () => {
  it('reads both gateways for each unique model in one replica read', async () => {
    mockedMget.mockResolvedValue(['1', null, null, '1']);

    const cooling = await getCoolingDownFreeModels([
      'Vendor/A:free',
      'vendor/a:free',
      'vendor/b:free',
    ]);

    expect([...cooling]).toEqual(['vendor/a:free', 'vendor/b:free']);
    expect(mockedGetReplicaReadRedisClient).toHaveBeenCalledTimes(1);
    expect(mockedMget).toHaveBeenCalledWith([
      expect.stringMatching(/^free-model-upstream-error:v1:[0-9a-f]{64}$/),
      expect.stringMatching(/^free-model-upstream-error:v1:[0-9a-f]{64}$/),
      expect.stringMatching(/^free-model-upstream-error:v1:[0-9a-f]{64}$/),
      expect.stringMatching(/^free-model-upstream-error:v1:[0-9a-f]{64}$/),
    ]);
  });

  it('returns an empty set when nothing is cooling down', async () => {
    mockedMget.mockResolvedValue([null, null]);

    await expect(getCoolingDownFreeModels(['vendor/a:free'])).resolves.toEqual(new Set());
  });

  it('returns an empty set without Redis for no models', async () => {
    await expect(getCoolingDownFreeModels([])).resolves.toEqual(new Set());
    expect(mockedGetReplicaReadRedisClient).not.toHaveBeenCalled();
  });

  it('treats Redis trouble as no cooldowns', async () => {
    mockedMget.mockRejectedValue(new Error('redis down'));

    await expect(getCoolingDownFreeModels(['vendor/a:free'])).resolves.toEqual(new Set());
  });
});
