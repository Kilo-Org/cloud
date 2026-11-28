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
  return { redisClient, getRedisClient: async () => redisClient };
});
const { redisClient } = jest.requireMock<{ redisClient: RedisClient }>(
  '@kilocode/web-shared/lib/redis'
);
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
const mockedRedisGet = jest.mocked(redisClient.get);
const mockedRedisSet = jest.mocked(redisClient.set);
const mockedRedisDel = jest.mocked(redisClient.del);

beforeEach(() => {
  process.env.BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID = 'test-byteplus-access';
  process.env.BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY = 'test-byteplus-secret';
  mockedGetAssignedCodingPlanApiKey.mockResolvedValue('managed-api-key');
  mockedGetMiniMaxUsage.mockResolvedValue(snapshot);
  mockedGetBytePlusUsage.mockResolvedValue(snapshot);
  mockedGetAssignedCodingPlanUsageContext.mockResolvedValue({
    providerId: 'byteplus-coding',
    seatId: 'seat-id',
  });
  mockedRedisGet.mockResolvedValue(null);
  mockedRedisSet.mockResolvedValue('OK');
  mockedRedisDel.mockResolvedValue(1);
});

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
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

  it('validates the assigned credential before serving a cache hit', async () => {
    mockedRedisGet.mockResolvedValue(JSON.stringify(snapshot));

    await expect(getCodingPlanUsageResponse('user-id', subscription)).resolves.toMatchObject({
      fetchedAt: snapshot.fetchedAt,
    });
    expect(mockedGetAssignedCodingPlanApiKey).toHaveBeenCalledTimes(1);
    expect(mockedGetMiniMaxUsage).not.toHaveBeenCalled();

    mockedGetAssignedCodingPlanApiKey.mockResolvedValueOnce(null);
    await expect(getCodingPlanUsageResponse('user-id', subscription)).rejects.toBeInstanceOf(
      CodingPlanUsageUnavailableError
    );
    expect(mockedRedisGet).toHaveBeenCalledTimes(1);
  });

  it('treats malformed and unavailable Redis entries as cache misses', async () => {
    mockedRedisGet
      .mockResolvedValueOnce('{}')
      .mockRejectedValueOnce(new Error('redis unavailable'));

    await getCodingPlanUsageResponse('user-id', subscription);
    await getCodingPlanUsageResponse('other-user-id', subscription);

    expect(mockedRedisDel).toHaveBeenCalledTimes(1);
    expect(mockedGetMiniMaxUsage).toHaveBeenCalledTimes(2);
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
  it('selects BytePlus for Lite and Pro and requires a resolved seat', async () => {
    const byteplus = {
      id: 'byteplus-subscription-id',
      planId: 'byteplus-coding-plan-team-lite',
      providerId: 'byteplus-coding',
      status: 'active',
      keyInventoryId: 'byteplus-inventory-id',
      hasUpstreamUsageId: true,
    };

    await expect(canQueryCodingPlanUsage(byteplus)).resolves.toBe(true);
    await expect(
      canQueryCodingPlanUsage({ ...byteplus, planId: 'byteplus-coding-plan-team-pro' })
    ).resolves.toBe(true);
    await expect(canQueryCodingPlanUsage({ ...byteplus, hasUpstreamUsageId: false })).resolves.toBe(
      false
    );
    await expect(canQueryCodingPlanUsage({ ...byteplus, keyInventoryId: null })).resolves.toBe(
      false
    );
  });

  it('requires a live subscription, retained assignment, and registered adapter', async () => {
    await expect(canQueryCodingPlanUsage(subscription)).resolves.toBe(true);
    await expect(canQueryCodingPlanUsage({ ...subscription, status: 'canceled' })).resolves.toBe(
      false
    );
    await expect(canQueryCodingPlanUsage({ ...subscription, keyInventoryId: null })).resolves.toBe(
      false
    );
    await expect(
      canQueryCodingPlanUsage({
        ...subscription,
        planId: 'byteplus-coding-plan-team-lite',
        providerId: 'byteplus-coding',
      })
    ).resolves.toBe(false);
  });

  it('hides BytePlus usage when the management pair is not configured', async () => {
    const byteplus = {
      id: 'byteplus-subscription-id',
      planId: 'byteplus-coding-plan-team-lite',
      providerId: 'byteplus-coding',
      status: 'active',
      keyInventoryId: 'byteplus-inventory-id',
      hasUpstreamUsageId: true,
    };
    const read = jest.fn(async (name: string, _optional: boolean) =>
      name === 'BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID' ? '' : 'installed-secret'
    );
    installServerSecretRead(read);

    await expect(canQueryCodingPlanUsage(byteplus)).resolves.toBe(false);
    expect(read).toHaveBeenCalledWith('BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID', true);
    expect(read).toHaveBeenCalledWith('BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY', true);
  });

  it('reads no secret for a MiniMax subscription', async () => {
    const read = jest.fn(async (_name: string, _optional: boolean) => 'installed-secret');
    installServerSecretRead(read);

    await expect(canQueryCodingPlanUsage(subscription)).resolves.toBe(true);
    expect(read).not.toHaveBeenCalled();
  });

  it('uses only the BytePlus seat context and keeps the inventory-based cache key', async () => {
    const byteplusSubscription = {
      id: 'byteplus-subscription-id',
      planId: 'byteplus-coding-plan-team-lite',
      providerId: 'byteplus-coding',
      status: 'active',
      keyInventoryId: 'byteplus-inventory-id',
      hasUpstreamUsageId: true,
    };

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
