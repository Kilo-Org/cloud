import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type * as TRPCServer from '@trpc/server';
import type * as ModelEvalIngestClient from '@/lib/model-eval-ingest-client';
import type * as ModelStatsCache from '@kilocode/web-shared/lib/model-stats/model-stats-cache';
import type * as NextCache from 'next/cache';
import type { ModelEvalSyncResult } from '@kilocode/sts-contracts';
import type * as AdminModelEvalIngestRouterModule from './admin-model-eval-ingest-router';

const mockSyncModelEvalPromotions = jest.fn<typeof ModelEvalIngestClient.syncModelEvalPromotions>();
const mockInvalidateModelStatsCache = jest.fn<typeof ModelStatsCache.invalidateModelStatsCache>();
const mockRevalidatePath = jest.fn<typeof NextCache.revalidatePath>();

jest.mock('@/lib/model-eval-ingest-client', () => ({
  syncModelEvalPromotions: (...args: Parameters<typeof mockSyncModelEvalPromotions>) =>
    mockSyncModelEvalPromotions(...args),
}));
jest.mock('@kilocode/web-shared/lib/model-stats/model-stats-cache', () => ({
  invalidateModelStatsCache: () => mockInvalidateModelStatsCache(),
}));
jest.mock('next/cache', () => ({
  revalidatePath: (...args: Parameters<typeof NextCache.revalidatePath>) =>
    mockRevalidatePath(...args),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => {
  const { initTRPC } = jest.requireActual<typeof TRPCServer>('@trpc/server');
  const t = initTRPC.create();
  return {
    createTRPCRouter: t.router,
    adminProcedure: t.procedure,
  };
});

const { adminModelEvalIngestRouter } = jest.requireActual<typeof AdminModelEvalIngestRouterModule>(
  './admin-model-eval-ingest-router'
);

const createCaller = (
  adminModelEvalIngestRouter as unknown as {
    createCaller: (ctx: object) => {
      syncNow: () => Promise<ModelEvalSyncResult>;
      repullPromotion: (input: { promotionName: string }) => Promise<ModelEvalSyncResult>;
    };
  }
).createCaller;

const syncResult: ModelEvalSyncResult = {
  success: true,
  inserted: 1,
  alreadyHad: 0,
  cacheRecomputes: 1,
  fetched: 1,
};

function expectInvalidationRevalidationAfterSync() {
  expect(mockInvalidateModelStatsCache).toHaveBeenCalledTimes(1);
  expect(mockRevalidatePath).toHaveBeenCalledTimes(2);
  expect(mockRevalidatePath).toHaveBeenNthCalledWith(1, '/api/models/stats');
  expect(mockRevalidatePath).toHaveBeenNthCalledWith(2, '/api/models/stats/[slug]', 'page');

  const syncOrder = mockSyncModelEvalPromotions.mock.invocationCallOrder[0];
  const invalidateOrder = mockInvalidateModelStatsCache.mock.invocationCallOrder[0];
  const firstRouteOrder = mockRevalidatePath.mock.invocationCallOrder[0];
  const secondRouteOrder = mockRevalidatePath.mock.invocationCallOrder[1];
  expect(syncOrder).toBeLessThan(invalidateOrder);
  expect(invalidateOrder).toBeLessThan(firstRouteOrder);
  expect(firstRouteOrder).toBeLessThan(secondRouteOrder);
}

describe('adminModelEvalIngestRouter', () => {
  beforeEach(() => {
    mockSyncModelEvalPromotions.mockReset();
    mockInvalidateModelStatsCache.mockReset();
    mockRevalidatePath.mockReset();
    mockSyncModelEvalPromotions.mockResolvedValue(syncResult);
  });

  test('syncNow invalidates the cache and revalidates both stats routes after syncing', async () => {
    const caller = createCaller({});

    await expect(caller.syncNow()).resolves.toEqual(syncResult);

    expect(mockSyncModelEvalPromotions).toHaveBeenCalledWith();
    expectInvalidationRevalidationAfterSync();
  });

  test('repullPromotion invalidates the cache and revalidates both stats routes after syncing', async () => {
    const caller = createCaller({});

    await expect(caller.repullPromotion({ promotionName: 'promotion-a' })).resolves.toEqual(
      syncResult
    );

    expect(mockSyncModelEvalPromotions).toHaveBeenCalledWith({ promotionName: 'promotion-a' });
    expectInvalidationRevalidationAfterSync();
  });
});
