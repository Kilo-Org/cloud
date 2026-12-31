import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { after } from 'next/server';
import { getDeferredRedisClient, getReplicaReadRedisClient } from '@kilocode/web-shared/lib/redis';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import {
  FREE_MODEL_UPSTREAM_ERROR_TTL_SECONDS,
  FREE_MODEL_UPSTREAM_STRIKE_THRESHOLD,
  FREE_MODEL_UPSTREAM_STRIKE_WINDOW_SECONDS,
  getFreeModelCooldownGateways,
  isFreeGatewayRoute,
  isFreeModelUpstreamCoolingDown,
  recordFreeModelUpstream503,
} from './free-model-upstream-error-cache';

jest.mock('next/server', () => ({ after: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const replicaReadClient = { exists: jest.fn(), mget: jest.fn() };
  const deferredRedisClient = { set: jest.fn(), incr: jest.fn(), expire: jest.fn() };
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
const mockedIncr = jest.mocked(deferredRedisClient.incr);
const mockedExpire = jest.mocked(deferredRedisClient.expire);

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

describe('recordFreeModelUpstream503', () => {
  it('records a strike without activating a cooldown for a single 503', async () => {
    mockedIncr.mockResolvedValue(1);

    recordFreeModelUpstream503('Vendor/Model:free', 'openrouter');
    expect(mockedIncr).not.toHaveBeenCalled();
    await runAfterTasks();

    const strikeKey = expect.stringMatching(/^free-model-upstream-strike:v1:[0-9a-f]{64}$/);
    expect(mockedIncr).toHaveBeenCalledWith(strikeKey);
    expect(mockedExpire).toHaveBeenCalledWith(
      strikeKey,
      FREE_MODEL_UPSTREAM_STRIKE_WINDOW_SECONDS,
      'NX'
    );
    expect(mockedSet).not.toHaveBeenCalled();
    expect(FREE_MODEL_UPSTREAM_STRIKE_THRESHOLD).toBe(3);
    expect(FREE_MODEL_UPSTREAM_STRIKE_WINDOW_SECONDS).toBe(30);
    expect(mockedGetDeferredRedisClient).toHaveBeenCalledTimes(1);
  });

  it('activates the cooldown after three qualifying 503s', async () => {
    mockedIncr.mockResolvedValueOnce(1).mockResolvedValueOnce(2).mockResolvedValueOnce(3);

    recordFreeModelUpstream503('vendor/model:free', 'openrouter');
    recordFreeModelUpstream503('vendor/model:free', 'openrouter');
    recordFreeModelUpstream503('vendor/model:free', 'openrouter');
    await runAfterTasks();

    expect(mockedIncr).toHaveBeenCalledTimes(3);
    expect(mockedExpire).toHaveBeenCalledTimes(3);
    expect(mockedSet).toHaveBeenCalledTimes(1);
    expect(mockedSet).toHaveBeenCalledWith(
      expect.stringMatching(/^free-model-upstream-error:v1:[0-9a-f]{64}$/),
      '1',
      { ex: FREE_MODEL_UPSTREAM_ERROR_TTL_SECONDS }
    );
    expect(FREE_MODEL_UPSTREAM_ERROR_TTL_SECONDS).toBe(60);
  });

  it('does not activate the cooldown below the strike threshold', async () => {
    mockedIncr.mockResolvedValue(2);

    recordFreeModelUpstream503('vendor/model:free', 'vercel');
    await runAfterTasks();

    expect(mockedSet).not.toHaveBeenCalled();
  });

  it('keys the model and gateway separately without exposing the model id', async () => {
    mockedIncr.mockResolvedValue(1);
    recordFreeModelUpstream503('vendor/model:free', 'openrouter');
    recordFreeModelUpstream503('vendor/model:free', 'vercel');
    recordFreeModelUpstream503('vendor/other:free', 'openrouter');
    await runAfterTasks();

    const keys = mockedIncr.mock.calls.map(([key]) => key);
    expect(new Set(keys).size).toBe(3);
    for (const key of keys) expect(key).toMatch(/^free-model-upstream-strike:v1:[0-9a-f]{64}$/);
    expect(keys.join(' ')).not.toContain('vendor/model');
  });

  it.each([
    ['', 'openrouter'],
    ['vendor/model:free', 'custom'],
    ['vendor/model:free', 'partner'],
  ] as const)('writes nothing for %s on %s', (model, providerType) => {
    recordFreeModelUpstream503(model, providerType);
    expect(mockedAfter).not.toHaveBeenCalled();
  });

  it('fails open when Redis errors', async () => {
    mockedIncr.mockRejectedValue(new Error('redis down'));

    recordFreeModelUpstream503('vendor/model:free', 'openrouter');
    await expect(runAfterTasks()).resolves.toBeUndefined();
    expect(mockedSet).not.toHaveBeenCalled();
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

describe('getFreeModelCooldownGateways', () => {
  it('reads both gateways for each unique model in one replica read', async () => {
    mockedMget.mockResolvedValue(['1', null, null, '1']);

    const cooling = await getFreeModelCooldownGateways([
      'Vendor/A:free',
      'vendor/a:free',
      'vendor/b:free',
    ]);

    expect(cooling.get('vendor/a:free')).toEqual(new Set(['openrouter']));
    expect(cooling.get('vendor/b:free')).toEqual(new Set(['vercel']));
    expect(mockedGetReplicaReadRedisClient).toHaveBeenCalledTimes(1);
    expect(mockedMget).toHaveBeenCalledWith([
      expect.stringMatching(/^free-model-upstream-error:v1:[0-9a-f]{64}$/),
      expect.stringMatching(/^free-model-upstream-error:v1:[0-9a-f]{64}$/),
      expect.stringMatching(/^free-model-upstream-error:v1:[0-9a-f]{64}$/),
      expect.stringMatching(/^free-model-upstream-error:v1:[0-9a-f]{64}$/),
    ]);
  });

  it('reports every cooling gateway for a model', async () => {
    mockedMget.mockResolvedValue(['1', '1']);

    const cooling = await getFreeModelCooldownGateways(['vendor/a:free']);

    expect(cooling.get('vendor/a:free')).toEqual(new Set(['openrouter', 'vercel']));
  });

  it('returns an empty map when nothing is cooling down', async () => {
    mockedMget.mockResolvedValue([null, null]);

    await expect(getFreeModelCooldownGateways(['vendor/a:free'])).resolves.toEqual(new Map());
  });

  it('returns an empty map without Redis for no models', async () => {
    await expect(getFreeModelCooldownGateways([])).resolves.toEqual(new Map());
    expect(mockedGetReplicaReadRedisClient).not.toHaveBeenCalled();
  });

  it('treats Redis trouble as no cooldowns', async () => {
    mockedMget.mockRejectedValue(new Error('redis down'));

    await expect(getFreeModelCooldownGateways(['vendor/a:free'])).resolves.toEqual(new Map());
  });
});
