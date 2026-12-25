import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import {
  getCachedCreditCategoryStats,
  invalidateCreditCategoryStatsCache,
  type CreditCategoryAggregateStats,
} from './credit-category-stats';

// Keep the global `jest`: the SWC transform only hoists `jest.mock` above static imports without
// the `@jest/globals` binding.
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));

function stats(category: string, totalDollars: number): CreditCategoryAggregateStats {
  return {
    credit_category: category,
    user_count: 1,
    credit_count: 1,
    total_dollars: totalDollars,
    user_count_last_week: 1,
    credit_count_last_week: 1,
    total_dollars_last_week: totalDollars,
    first_used_at: null,
    last_used_at: null,
    blocked_user_count: 0,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('getCachedCreditCategoryStats failure cleanup', () => {
  beforeEach(() => {
    invalidateCreditCategoryStatsCache();
  });

  afterEach(() => {
    invalidateCreditCategoryStatsCache();
  });

  it('clears rejected in-flight entry so next read uses fresh loader and caches it', async () => {
    const failingLoader = jest.fn(async (): Promise<CreditCategoryAggregateStats[]> => {
      throw new Error('loader failed');
    });

    await expect(getCachedCreditCategoryStats('promo', failingLoader)).rejects.toThrow(
      'loader failed'
    );

    const recovered = [stats('promo', 42)];
    const recoveryLoader = jest.fn(async () => recovered);

    await expect(getCachedCreditCategoryStats('promo', recoveryLoader)).resolves.toBe(recovered);
    expect(recoveryLoader).toHaveBeenCalledTimes(1);

    const shouldNotRun = jest.fn(async (): Promise<CreditCategoryAggregateStats[]> => {
      throw new Error('cache miss');
    });

    await expect(getCachedCreditCategoryStats('promo', shouldNotRun)).resolves.toBe(recovered);
    expect(shouldNotRun).not.toHaveBeenCalled();
  });

  it('clears an in-flight entry when the loader throws synchronously', async () => {
    const throwingLoader = jest.fn((): Promise<CreditCategoryAggregateStats[]> => {
      throw new Error('sync failure');
    });

    await expect(getCachedCreditCategoryStats('sync', throwingLoader)).rejects.toThrow(
      'sync failure'
    );

    const recovered = [stats('sync', 7)];
    const recoveryLoader = jest.fn(async () => recovered);

    await expect(getCachedCreditCategoryStats('sync', recoveryLoader)).resolves.toBe(recovered);
    expect(recoveryLoader).toHaveBeenCalledTimes(1);

    const shouldNotRun = jest.fn(async (): Promise<CreditCategoryAggregateStats[]> => {
      throw new Error('cache miss');
    });

    await expect(getCachedCreditCategoryStats('sync', shouldNotRun)).resolves.toBe(recovered);
    expect(shouldNotRun).not.toHaveBeenCalled();
  });

  it('rejects all concurrent callers sharing a failing loader and allows recovery', async () => {
    const gate = deferred<CreditCategoryAggregateStats[]>();
    const failingLoader = jest.fn(() => gate.promise);

    const first = getCachedCreditCategoryStats('shared', failingLoader);
    const second = getCachedCreditCategoryStats('shared', failingLoader);
    await Promise.resolve();
    expect(failingLoader).toHaveBeenCalledTimes(1);

    gate.reject(new Error('shared failure'));

    await expect(first).rejects.toThrow('shared failure');
    await expect(second).rejects.toThrow('shared failure');

    const recovered = [stats('shared', 11)];
    const recoveryLoader = jest.fn(async () => recovered);

    await expect(getCachedCreditCategoryStats('shared', recoveryLoader)).resolves.toBe(recovered);
    expect(recoveryLoader).toHaveBeenCalledTimes(1);
  });

  it('keeps newer in-flight loader when an invalidated older loader rejects', async () => {
    const oldGate = deferred<CreditCategoryAggregateStats[]>();
    const oldLoader = jest.fn(() => oldGate.promise);
    const oldCall = getCachedCreditCategoryStats('race', oldLoader);
    const oldRejection = expect(oldCall).rejects.toThrow('old failure');

    invalidateCreditCategoryStatsCache('race');

    const newGate = deferred<CreditCategoryAggregateStats[]>();
    const newLoader = jest.fn(() => newGate.promise);
    const newCall = getCachedCreditCategoryStats('race', newLoader);
    const sharedNewCall = getCachedCreditCategoryStats('race', newLoader);
    await Promise.resolve();
    expect(oldLoader).toHaveBeenCalledTimes(1);
    expect(newLoader).toHaveBeenCalledTimes(1);

    oldGate.reject(new Error('old failure'));
    await oldRejection;

    const followUpLoader = jest.fn(async () => [stats('race', 99)]);
    const sharedFollowUp = getCachedCreditCategoryStats('race', followUpLoader);
    expect(newLoader).toHaveBeenCalledTimes(1);
    expect(followUpLoader).not.toHaveBeenCalled();

    const fresh = [stats('race', 5)];
    newGate.resolve(fresh);

    await expect(newCall).resolves.toBe(fresh);
    await expect(sharedNewCall).resolves.toBe(fresh);
    await expect(sharedFollowUp).resolves.toBe(fresh);
  });
});
