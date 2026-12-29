import {
  CREDIT_CATEGORY_STATS_CACHE_TTL_MS,
  getCachedCreditCategoryStats,
  invalidateCreditCategoryStatsCache,
  PAID_CREDIT_CATEGORY_KEY,
  toGuiCreditCategoryStatistics,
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

  it('removes rejected in-flight loads so subsequent reads retry and cache the result', async () => {
    const failure = new Error('stats query failed');
    const rejectedLoader = jest.fn(async () => {
      throw failure;
    });
    const recoveredLoader = jest.fn(async () => [PAID_CATEGORY]);

    const firstPromise = getCachedCreditCategoryStats('paid', rejectedLoader);
    const concurrentPromise = getCachedCreditCategoryStats('paid', rejectedLoader);

    await Promise.all([
      expect(firstPromise).rejects.toBe(failure),
      expect(concurrentPromise).rejects.toBe(failure),
    ]);
    expect(rejectedLoader).toHaveBeenCalledTimes(1);

    await expect(getCachedCreditCategoryStats('paid', recoveredLoader)).resolves.toEqual([
      PAID_CATEGORY,
    ]);
    expect(recoveredLoader).toHaveBeenCalledTimes(1);

    await expect(getCachedCreditCategoryStats('paid', recoveredLoader)).resolves.toEqual([
      PAID_CATEGORY,
    ]);
    expect(recoveredLoader).toHaveBeenCalledTimes(1);
  });

  it('does not remove a newer in-flight load when a stale load rejects after invalidation', async () => {
    let rejectStale!: (reason: Error) => void;
    const staleLoader = jest.fn(
      () =>
        new Promise<CreditCategoryAggregateStats[]>((_, reject) => {
          rejectStale = reject;
        })
    );
    let resolveNewer!: (value: CreditCategoryAggregateStats[]) => void;
    const newerLoader = jest.fn(
      () =>
        new Promise<CreditCategoryAggregateStats[]>(resolve => {
          resolveNewer = resolve;
        })
    );
    const fallbackLoader = jest.fn(async () => [OTHER_CATEGORY]);

    const stalePromise = getCachedCreditCategoryStats('paid', staleLoader);
    await Promise.resolve();
    expect(staleLoader).toHaveBeenCalledTimes(1);

    invalidateCreditCategoryStatsCache('paid');

    const newerPromise = getCachedCreditCategoryStats('paid', newerLoader);
    await Promise.resolve();
    expect(newerLoader).toHaveBeenCalledTimes(1);

    const failure = new Error('stale stats load failed');
    rejectStale(failure);
    await expect(stalePromise).rejects.toBe(failure);

    const joinedPromise = getCachedCreditCategoryStats('paid', fallbackLoader);
    await Promise.resolve();
    expect(fallbackLoader).not.toHaveBeenCalled();

    resolveNewer([PAID_CATEGORY]);
    await expect(joinedPromise).resolves.toEqual([PAID_CATEGORY]);
    await expect(newerPromise).resolves.toEqual([PAID_CATEGORY]);
    expect(newerLoader).toHaveBeenCalledTimes(1);
    expect(fallbackLoader).not.toHaveBeenCalled();
  });

  it('reuses a fresh all-categories cache entry for default keyed reads without caching a duplicate key', async () => {
    const allLoader = jest.fn(async () => [
      ALL_CATEGORIES,
      PAID_CATEGORY,
      OTHER_CATEGORY,
      LITERAL_ALL_CATEGORY,
    ]);

    await expect(getCachedCreditCategoryStats(null, allLoader)).resolves.toEqual([
      ALL_CATEGORIES,
      PAID_CATEGORY,
      OTHER_CATEGORY,
      LITERAL_ALL_CATEGORY,
    ]);

    await expect(getCachedCreditCategoryStats(PAID_CREDIT_CATEGORY_KEY)).resolves.toEqual([
      ALL_CATEGORIES,
    ]);
    await expect(getCachedCreditCategoryStats('paid')).resolves.toEqual([PAID_CATEGORY]);
    await expect(getCachedCreditCategoryStats('all')).resolves.toEqual([LITERAL_ALL_CATEGORY]);
    await expect(getCachedCreditCategoryStats('unknown')).resolves.toEqual([]);
    expect(allLoader).toHaveBeenCalledTimes(1);

    // The fallback read must not have written a keyed entry that shadows custom loaders.
    const customLoader = jest.fn(async () => [OTHER_CATEGORY]);
    await expect(getCachedCreditCategoryStats('paid', customLoader)).resolves.toEqual([
      OTHER_CATEGORY,
    ]);
    expect(customLoader).toHaveBeenCalledTimes(1);
  });

  it('does not extend the all-categories TTL when serving a keyed fallback read', async () => {
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);

    try {
      const allLoader = jest.fn(async () => [ALL_CATEGORIES, PAID_CATEGORY]);

      await expect(getCachedCreditCategoryStats(null, allLoader)).resolves.toEqual([
        ALL_CATEGORIES,
        PAID_CATEGORY,
      ]);

      now += CREDIT_CATEGORY_STATS_CACHE_TTL_MS - 1;
      await expect(getCachedCreditCategoryStats('paid')).resolves.toEqual([PAID_CATEGORY]);

      now += 1;
      await expect(getCachedCreditCategoryStats(null, allLoader)).resolves.toEqual([
        ALL_CATEGORIES,
        PAID_CATEGORY,
      ]);
      expect(allLoader).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('maps aggregate rows into the GUI statistics payload shared by the API and page', () => {
    const paid = toGuiCreditCategoryStatistics(makeStats(null), undefined);
    expect(paid).toEqual(
      expect.objectContaining({
        credit_category: PAID_CREDIT_CATEGORY_KEY,
        adminUI_label: 'Paid Credits',
        description: 'Credits purchased by users',
        first_used_at: null,
        last_used_at: null,
      })
    );

    const promo = toGuiCreditCategoryStatistics(
      { ...makeStats('promo'), first_used_at: '2026-01-01T00:00:00.000Z' },
      { credit_category: 'promo', adminUI_label: 'Promo Credits', is_idempotent: true }
    );
    expect(promo).toEqual(
      expect.objectContaining({
        credit_category: 'promo',
        adminUI_label: 'Promo Credits',
        first_used_at: new Date('2026-01-01T00:00:00.000Z'),
      })
    );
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
});
