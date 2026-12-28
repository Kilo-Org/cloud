import { getAssignedCodingPlanApiKey, getAssignedCodingPlanUsageContext } from '@/lib/coding-plans';
import { getBytePlusUsage } from '@/lib/coding-plans/byteplus-usage';
import { getMiniMaxUsage } from '@/lib/coding-plans/minimax-usage';
import {
  canQueryCodingPlanUsage,
  CodingPlanUsageUnavailableError,
  getCodingPlanUsageResponse,
} from '@/lib/coding-plans/usage';
import { CodingPlanUsageError, type CodingPlanUsageSnapshot } from './usage-contract';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

jest.mock('@/lib/coding-plans', () => ({
  getAssignedCodingPlanApiKey: jest.fn(),
  getAssignedCodingPlanUsageContext: jest.fn(),
}));
jest.mock('@/lib/coding-plans/byteplus-usage', () => ({
  getBytePlusUsage: jest.fn(),
}));
jest.mock('@/lib/coding-plans/minimax-usage', () => ({
  getMiniMaxUsage: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = {
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
  };
  const replicaReadRedisClient = {
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
  };
  return {
    redisClient,
    replicaReadRedisClient,
    getRedisClient: async () => redisClient,
    getReplicaReadRedisClient: async () => replicaReadRedisClient,
  };
});
const { redisClient, replicaReadRedisClient } = jest.requireMock<{
  redisClient: RedisClient;
  replicaReadRedisClient: RedisClient;
}>('@kilocode/web-shared/lib/redis');
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: jest.fn(() => jest.fn()),
}));

const subscription = {
  id: 'subscription-id',
  planId: 'minimax-token-plan-plus',
  providerId: 'minimax',
  status: 'active',
  keyInventoryId: 'inventory-id',
};
const snapshot: CodingPlanUsageSnapshot = {
  fetchedAt: '2026-08-05T12:00:00.000Z',
  windows: [
    {
      id: 'short_term',
      remainingPercent: 75,
      resetsAt: '2026-08-05T17:00:00.000Z',
      period: { unit: 'hour', value: 5 },
    },
  ],
};

const mockedGetAssignedCodingPlanApiKey = jest.mocked(getAssignedCodingPlanApiKey);
const mockedGetAssignedCodingPlanUsageContext = jest.mocked(getAssignedCodingPlanUsageContext);
const mockedGetBytePlusUsage = jest.mocked(getBytePlusUsage);
const mockedGetMiniMaxUsage = jest.mocked(getMiniMaxUsage);
const mockedRedisGet = jest.mocked(replicaReadRedisClient.get);
const mockedReplicaRedisSet = jest.mocked(replicaReadRedisClient.set);
const mockedReplicaRedisDel = jest.mocked(replicaReadRedisClient.del);
const mockedRedisSet = jest.mocked(redisClient.set);
const mockedRedisDel = jest.mocked(redisClient.del);
const originalSecretRead = globalThis.__kilocodeServerSecretRead;

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID: 'test-byteplus-access',
    BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY: 'test-byteplus-secret',
  });
  mockedGetAssignedCodingPlanApiKey.mockResolvedValue('managed-api-key');
  mockedGetMiniMaxUsage.mockResolvedValue(snapshot);
  mockedGetBytePlusUsage.mockResolvedValue(snapshot);
  mockedGetAssignedCodingPlanUsageContext.mockResolvedValue({
    providerId: 'byteplus-coding',
    seatId: 'seat-id',
  });
  mockedRedisGet.mockResolvedValue(null);
  mockedReplicaRedisSet.mockResolvedValue('OK');
  mockedReplicaRedisDel.mockResolvedValue(1);
  mockedRedisSet.mockResolvedValue('OK');
  mockedRedisDel.mockResolvedValue(1);
});

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = originalSecretRead;
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

describe('Coding Plan usage cache', () => {
  it('caches a successful normalized provider response for 60 seconds', async () => {
    await expect(getCodingPlanUsageResponse('user-id', subscription)).resolves.toMatchObject({
      fetchedAt: snapshot.fetchedAt,
      subscription: { id: subscription.id, windows: snapshot.windows },
    });

    expect(mockedRedisSet).toHaveBeenCalledWith(
      'coding-plan-usage:v1:user-id:subscription-id:minimax-token-plan-plus:minimax:inventory-id',
      JSON.stringify(snapshot),
      { ex: 60 }
    );
  });

  it('skips credential lookup when serving a cache hit', async () => {
    mockedRedisGet.mockResolvedValue(JSON.stringify(snapshot));

    await expect(getCodingPlanUsageResponse('user-id', subscription)).resolves.toMatchObject({
      fetchedAt: snapshot.fetchedAt,
    });
    expect(mockedGetAssignedCodingPlanApiKey).not.toHaveBeenCalled();
    expect(mockedGetMiniMaxUsage).not.toHaveBeenCalled();
  });

  it('rejects a corrupt inventory assignment before touching Redis', async () => {
    await expect(
      getCodingPlanUsageResponse('user-id', { ...subscription, hasAssignedInventory: false })
    ).rejects.toBeInstanceOf(CodingPlanUsageUnavailableError);
    await expect(
      getCodingPlanUsageResponse('user-id', { ...subscription, keyInventoryId: null })
    ).rejects.toBeInstanceOf(CodingPlanUsageUnavailableError);

    expect(mockedRedisGet).not.toHaveBeenCalled();
    expect(mockedGetAssignedCodingPlanApiKey).not.toHaveBeenCalled();
  });

  it('rejects a missing assigned credential on a cache miss without caching', async () => {
    mockedGetAssignedCodingPlanApiKey.mockResolvedValueOnce(null);

    await expect(getCodingPlanUsageResponse('user-id', subscription)).rejects.toBeInstanceOf(
      CodingPlanUsageUnavailableError
    );
    expect(mockedRedisSet).not.toHaveBeenCalled();
    expect(mockedGetMiniMaxUsage).not.toHaveBeenCalled();
  });

  it('treats malformed and unavailable Redis entries as cache misses', async () => {
    mockedRedisGet
      .mockResolvedValueOnce('{}')
      .mockRejectedValueOnce(new Error('redis unavailable'));

    await getCodingPlanUsageResponse('user-id', subscription);
    await getCodingPlanUsageResponse('other-user-id', subscription);

    expect(mockedRedisDel).toHaveBeenCalledTimes(1);
    expect(mockedReplicaRedisDel).not.toHaveBeenCalled();
    expect(mockedGetMiniMaxUsage).toHaveBeenCalledTimes(2);
  });

  it('reads through the replica read client and invalidates malformed entries through the primary client', async () => {
    mockedRedisGet.mockResolvedValueOnce('{}').mockResolvedValueOnce(JSON.stringify(snapshot));

    await getCodingPlanUsageResponse('user-id', subscription);
    await getCodingPlanUsageResponse('other-user-id', subscription);

    expect(mockedRedisGet).toHaveBeenCalledTimes(2);
    expect(mockedRedisDel).toHaveBeenCalledTimes(1);
    expect(mockedReplicaRedisDel).not.toHaveBeenCalled();
    expect(mockedRedisSet).toHaveBeenCalledTimes(1);
    expect(mockedReplicaRedisSet).not.toHaveBeenCalled();
  });

  it('fails open when a successful provider response cannot be cached', async () => {
    mockedRedisSet.mockRejectedValue(new Error('redis unavailable'));

    await expect(getCodingPlanUsageResponse('user-id', subscription)).resolves.toMatchObject({
      fetchedAt: snapshot.fetchedAt,
    });
  });

  it('does not cache provider errors', async () => {
    mockedGetMiniMaxUsage.mockRejectedValue(new CodingPlanUsageError('http'));

    await expect(getCodingPlanUsageResponse('user-id', subscription)).rejects.toMatchObject({
      code: 'http',
    });
    expect(mockedRedisSet).not.toHaveBeenCalled();

    mockedGetMiniMaxUsage.mockResolvedValue(snapshot);
    await expect(getCodingPlanUsageResponse('user-id', subscription)).resolves.toMatchObject({
      fetchedAt: snapshot.fetchedAt,
    });
    expect(mockedGetMiniMaxUsage).toHaveBeenCalledTimes(2);
    expect(mockedRedisSet).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent requests for the same cache key', async () => {
    const [first, second] = await Promise.all([
      getCodingPlanUsageResponse('user-id', subscription),
      getCodingPlanUsageResponse('user-id', subscription),
    ]);

    expect(first).toEqual(second);
    expect(mockedGetAssignedCodingPlanApiKey).toHaveBeenCalledTimes(1);
    expect(mockedRedisGet).toHaveBeenCalledTimes(1);
    expect(mockedGetMiniMaxUsage).toHaveBeenCalledTimes(1);
    expect(mockedRedisSet).toHaveBeenCalledTimes(1);
  });

  it('does not coalesce requests across inventory assignments', async () => {
    await Promise.all([
      getCodingPlanUsageResponse('user-id', subscription),
      getCodingPlanUsageResponse('user-id', { ...subscription, keyInventoryId: 'other-inventory' }),
    ]);

    expect(mockedRedisGet).toHaveBeenCalledTimes(2);
    expect(mockedGetMiniMaxUsage).toHaveBeenCalledTimes(2);
    expect(mockedRedisSet.mock.calls.map(([key]) => key)).toEqual([
      'coding-plan-usage:v1:user-id:subscription-id:minimax-token-plan-plus:minimax:inventory-id',
      'coding-plan-usage:v1:user-id:subscription-id:minimax-token-plan-plus:minimax:other-inventory',
    ]);
  });
});

describe('Coding Plan usage capability', () => {
  const byteplusSubscription = {
    id: 'byteplus-subscription-id',
    planId: 'byteplus-coding-plan-team-lite',
    providerId: 'byteplus-coding',
    status: 'active',
    keyInventoryId: 'byteplus-inventory-id',
    hasUpstreamUsageId: true,
  };

  it('selects BytePlus for Lite and Pro and requires a resolved seat', () => {
    expect(canQueryCodingPlanUsage(byteplusSubscription)).toBe(true);
    expect(
      canQueryCodingPlanUsage({ ...byteplusSubscription, planId: 'byteplus-coding-plan-team-pro' })
    ).toBe(true);
    expect(canQueryCodingPlanUsage({ ...byteplusSubscription, hasUpstreamUsageId: false })).toBe(
      false
    );
    expect(canQueryCodingPlanUsage({ ...byteplusSubscription, keyInventoryId: null })).toBe(false);

    process.env.BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID = ' \t';
    expect(canQueryCodingPlanUsage(byteplusSubscription)).toBe(false);
  });

  it('serves cached BytePlus usage when the enrolled credentials cannot be fetched', async () => {
    delete process.env.BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID;
    delete process.env.BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY;
    installServerSecretRead(
      Object.assign(
        async () => {
          throw new Error('STS is unavailable');
        },
        { fromSts: (name: string) => name.startsWith('BYTEPLUS_CODING_PLAN_') }
      )
    );
    mockedRedisGet.mockResolvedValue(JSON.stringify(snapshot));

    expect(canQueryCodingPlanUsage(byteplusSubscription)).toBe(true);
    await expect(
      getCodingPlanUsageResponse('user-id', byteplusSubscription)
    ).resolves.toMatchObject({
      fetchedAt: snapshot.fetchedAt,
      subscription: { windows: snapshot.windows },
    });
    expect(mockedGetBytePlusUsage).not.toHaveBeenCalled();
  });

  it('requires a live subscription, retained assignment, and registered adapter', () => {
    expect(canQueryCodingPlanUsage(subscription)).toBe(true);
    expect(canQueryCodingPlanUsage({ ...subscription, status: 'canceled' })).toBe(false);
    expect(canQueryCodingPlanUsage({ ...subscription, keyInventoryId: null })).toBe(false);
    expect(
      canQueryCodingPlanUsage({
        ...subscription,
        planId: 'byteplus-coding-plan-team-lite',
        providerId: 'byteplus-coding',
      })
    ).toBe(false);
  });

  it('uses only the BytePlus seat context and keeps the inventory-based cache key', async () => {
    await expect(
      getCodingPlanUsageResponse('user-id', byteplusSubscription)
    ).resolves.toMatchObject({
      subscription: {
        id: byteplusSubscription.id,
        windows: snapshot.windows,
      },
    });
    expect(mockedGetAssignedCodingPlanUsageContext).toHaveBeenCalledWith({
      inventoryId: 'byteplus-inventory-id',
      userId: 'user-id',
      planId: 'byteplus-coding-plan-team-lite',
      providerId: 'byteplus-coding',
    });
    expect(mockedGetAssignedCodingPlanApiKey).not.toHaveBeenCalled();
    expect(mockedGetBytePlusUsage).toHaveBeenCalledWith('seat-id');
    expect(mockedRedisSet).toHaveBeenCalledWith(
      'coding-plan-usage:v1:user-id:byteplus-subscription-id:byteplus-coding-plan-team-lite:byteplus-coding:byteplus-inventory-id',
      JSON.stringify(snapshot),
      { ex: 60 }
    );
  });
});
