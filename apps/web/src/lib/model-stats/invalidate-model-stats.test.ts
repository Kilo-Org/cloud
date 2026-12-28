import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type * as ModelStatsCache from '@kilocode/web-shared/lib/model-stats/model-stats-cache';
import type * as NextCache from 'next/cache';
import type * as InvalidateModelStats from './invalidate-model-stats';

const mockInvalidateModelStatsCache = jest.fn<typeof ModelStatsCache.invalidateModelStatsCache>();
const mockRevalidatePath = jest.fn<typeof NextCache.revalidatePath>();

jest.mock('@kilocode/web-shared/lib/model-stats/model-stats-cache', () => ({
  invalidateModelStatsCache: () => mockInvalidateModelStatsCache(),
}));
jest.mock('next/cache', () => ({
  revalidatePath: (...args: Parameters<typeof NextCache.revalidatePath>) =>
    mockRevalidatePath(...args),
}));

const { invalidateAndRevalidateModelStats } = jest.requireActual<typeof InvalidateModelStats>(
  './invalidate-model-stats'
);

describe('invalidateAndRevalidateModelStats', () => {
  beforeEach(() => {
    mockInvalidateModelStatsCache.mockReset();
    mockRevalidatePath.mockReset();
  });

  test('invalidates the cache before revalidating both stats routes', () => {
    invalidateAndRevalidateModelStats();

    expect(mockInvalidateModelStatsCache).toHaveBeenCalledTimes(1);
    expect(mockRevalidatePath).toHaveBeenCalledTimes(2);
    expect(mockRevalidatePath).toHaveBeenNthCalledWith(1, '/api/models/stats');
    expect(mockRevalidatePath).toHaveBeenNthCalledWith(2, '/api/models/stats/[slug]', 'page');
    expect(mockInvalidateModelStatsCache.mock.invocationCallOrder[0]).toBeLessThan(
      mockRevalidatePath.mock.invocationCallOrder[0]
    );
  });
});
