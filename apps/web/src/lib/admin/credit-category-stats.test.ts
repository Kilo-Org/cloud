import {
  CREDIT_CATEGORY_STATS_CACHE_TTL_MS,
  getCachedCreditCategoryStats,
  invalidateCreditCategoryStatsCache,
  type CreditCategoryAggregateStats,
} from './credit-category-stats';

function makeStats(credit_category: string | null): CreditCategoryAggregateStats {
  return {
    credit_category,
    user_count: 1,
    credit_count: 1,
    total_dollars: 1,
    user_count_last_week: 1,
    credit_count_last_week: 1,
    total_dollars_last_week: 1,
    first_used_at: null,
    last_used_at: null,
    blocked_user_count: 0,
  };
}

const ALL_CATEGORIES = makeStats(null);
const PAID_CATEGORY = makeStats('paid');
const OTHER_CATEGORY = makeStats('other');
const LITERAL_ALL_CATEGORY = makeStats('all');

describe('credit category stats cache', () => {
  beforeEach(() => {
    invalidateCreditCategoryStatsCache();
  });

  afterEach(() => {
    invalidateCreditCategoryStatsCache();
  });

  it('keyed invalidation clears the all-categories and target entries but keeps unrelated keys', async () => {
    const allLoader = jest.fn(async () => [ALL_CATEGORIES]);
    const paidLoader = jest.fn(async () => [PAID_CATEGORY]);
    const otherLoader = jest.fn(async () => [OTHER_CATEGORY]);

    await expect(getCachedCreditCategoryStats(null, allLoader)).resolves.toEqual([ALL_CATEGORIES]);
    await expect(getCachedCreditCategoryStats('paid', paidLoader)).resolves.toEqual([
      PAID_CATEGORY,
    ]);
    await expect(getCachedCreditCategoryStats('other', otherLoader)).resolves.toEqual([
      OTHER_CATEGORY,
    ]);

    invalidateCreditCategoryStatsCache('paid');

    await expect(getCachedCreditCategoryStats('other', otherLoader)).resolves.toEqual([
      OTHER_CATEGORY,
    ]);
    expect(otherLoader).toHaveBeenCalledTimes(1);

    await expect(getCachedCreditCategoryStats(null, allLoader)).resolves.toEqual([ALL_CATEGORIES]);
    expect(allLoader).toHaveBeenCalledTimes(2);

    await expect(getCachedCreditCategoryStats('paid', paidLoader)).resolves.toEqual([
      PAID_CATEGORY,
    ]);
    expect(paidLoader).toHaveBeenCalledTimes(2);
  });

  it('unkeyed invalidation clears all cached entries', async () => {
    const allLoader = jest.fn(async () => [ALL_CATEGORIES]);
    const paidLoader = jest.fn(async () => [PAID_CATEGORY]);
    const otherLoader = jest.fn(async () => [OTHER_CATEGORY]);

    await getCachedCreditCategoryStats(null, allLoader);
    await getCachedCreditCategoryStats('paid', paidLoader);
    await getCachedCreditCategoryStats('other', otherLoader);

    invalidateCreditCategoryStatsCache();

    await expect(getCachedCreditCategoryStats(null, allLoader)).resolves.toEqual([ALL_CATEGORIES]);
    await expect(getCachedCreditCategoryStats('paid', paidLoader)).resolves.toEqual([
      PAID_CATEGORY,
    ]);
    await expect(getCachedCreditCategoryStats('other', otherLoader)).resolves.toEqual([
      OTHER_CATEGORY,
    ]);
    expect(allLoader).toHaveBeenCalledTimes(2);
    expect(paidLoader).toHaveBeenCalledTimes(2);
    expect(otherLoader).toHaveBeenCalledTimes(2);
  });

  it('keeps a category literally named all separate from the all-categories entry', async () => {
    const allLoader = jest.fn(async () => [ALL_CATEGORIES]);
    const literalAllLoader = jest.fn(async () => [LITERAL_ALL_CATEGORY]);

    await expect(getCachedCreditCategoryStats(null, allLoader)).resolves.toEqual([ALL_CATEGORIES]);
    await expect(getCachedCreditCategoryStats('all', literalAllLoader)).resolves.toEqual([
      LITERAL_ALL_CATEGORY,
    ]);

    invalidateCreditCategoryStatsCache('paid');

    await expect(getCachedCreditCategoryStats(null, allLoader)).resolves.toEqual([ALL_CATEGORIES]);
    await expect(getCachedCreditCategoryStats('all', literalAllLoader)).resolves.toEqual([
      LITERAL_ALL_CATEGORY,
    ]);
    expect(allLoader).toHaveBeenCalledTimes(2);
    expect(literalAllLoader).toHaveBeenCalledTimes(1);
  });

  it('serves cached stats before TTL expiry and reloads at the exact boundary', async () => {
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);

    try {
      const loader = jest
        .fn()
        .mockResolvedValueOnce([PAID_CATEGORY])
        .mockResolvedValueOnce([OTHER_CATEGORY])
        .mockResolvedValueOnce([PAID_CATEGORY]);

      await expect(getCachedCreditCategoryStats('paid', loader)).resolves.toEqual([PAID_CATEGORY]);
      expect(loader).toHaveBeenCalledTimes(1);

      now += CREDIT_CATEGORY_STATS_CACHE_TTL_MS - 1;
      await expect(getCachedCreditCategoryStats('paid', loader)).resolves.toEqual([PAID_CATEGORY]);
      expect(loader).toHaveBeenCalledTimes(1);

      now += 1;
      await expect(getCachedCreditCategoryStats('paid', loader)).resolves.toEqual([OTHER_CATEGORY]);
      expect(loader).toHaveBeenCalledTimes(2);

      now += CREDIT_CATEGORY_STATS_CACHE_TTL_MS - 1;
      await expect(getCachedCreditCategoryStats('paid', loader)).resolves.toEqual([OTHER_CATEGORY]);
      expect(loader).toHaveBeenCalledTimes(2);

      now += 1;
      await expect(getCachedCreditCategoryStats('paid', loader)).resolves.toEqual([PAID_CATEGORY]);
      expect(loader).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not cache in-flight loads started before keyed invalidation', async () => {
    let resolveFirstPaid!: (value: CreditCategoryAggregateStats[]) => void;
    const firstPaidLoader = jest.fn(
      () =>
        new Promise<CreditCategoryAggregateStats[]>(resolve => {
          resolveFirstPaid = resolve;
        })
    );
    const secondPaidLoader = jest.fn(async () => [PAID_CATEGORY]);

    const firstPaidPromise = getCachedCreditCategoryStats('paid', firstPaidLoader);
    await Promise.resolve();
    expect(firstPaidLoader).toHaveBeenCalledTimes(1);

    invalidateCreditCategoryStatsCache('paid');

    const secondPaidPromise = getCachedCreditCategoryStats('paid', secondPaidLoader);
    await Promise.resolve();
    expect(secondPaidLoader).toHaveBeenCalledTimes(1);

    resolveFirstPaid([OTHER_CATEGORY]);
    await expect(firstPaidPromise).resolves.toEqual([OTHER_CATEGORY]);
    await expect(secondPaidPromise).resolves.toEqual([PAID_CATEGORY]);

    await expect(getCachedCreditCategoryStats('paid', secondPaidLoader)).resolves.toEqual([
      PAID_CATEGORY,
    ]);
    expect(secondPaidLoader).toHaveBeenCalledTimes(1);
  });

  it('removes a rejected in-flight loader so later calls retry and cache the result', async () => {
    let rejectFirst!: (reason: Error) => void;
    const firstLoader = jest.fn(
      () =>
        new Promise<CreditCategoryAggregateStats[]>((_resolve, reject) => {
          rejectFirst = reject;
        })
    );
    const retryLoader = jest.fn(async () => [PAID_CATEGORY]);

    const firstPromise = getCachedCreditCategoryStats('paid', firstLoader);
    const concurrentPromise = getCachedCreditCategoryStats('paid', firstLoader);
    await Promise.resolve();
    expect(firstLoader).toHaveBeenCalledTimes(1);

    rejectFirst(new Error('loader failed'));
    await expect(firstPromise).rejects.toThrow('loader failed');
    await expect(concurrentPromise).rejects.toThrow('loader failed');

    await expect(getCachedCreditCategoryStats('paid', retryLoader)).resolves.toEqual([
      PAID_CATEGORY,
    ]);
    expect(retryLoader).toHaveBeenCalledTimes(1);

    await expect(getCachedCreditCategoryStats('paid', retryLoader)).resolves.toEqual([
      PAID_CATEGORY,
    ]);
    expect(retryLoader).toHaveBeenCalledTimes(1);
  });
});
