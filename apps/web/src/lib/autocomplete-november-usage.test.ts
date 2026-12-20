import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { captureException } from '@sentry/nextjs';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  AUTOCOMPLETE_NOVEMBER_USAGE_CACHE_MAX_ENTRIES,
  AUTOCOMPLETE_NOVEMBER_USAGE_CACHE_TTL_MS,
  hadAutocompleteUsageInNovember2026,
  invalidateAutocompleteNovemberUsageCache,
} from './autocomplete-november-usage';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

let limitImpl: () => Promise<unknown[]> = async () => [];

function spyOnUsageSelect() {
  const limit = jest.fn(() => limitImpl());
  const where = jest.fn(() => ({ limit }));
  const innerJoin = jest.fn(() => ({ where }));
  const from = jest.fn(() => ({ innerJoin }));
  const select = jest.spyOn(readDb, 'select').mockImplementation((() => ({
    from,
  })) as unknown as typeof readDb.select);
  const transaction = jest.spyOn(readDb, 'transaction');
  return { select, transaction };
}

const USAGE_ROW = [{ day: '2026-11-15' }];

describe('hadAutocompleteUsageInNovember2026', () => {
  beforeEach(() => {
    invalidateAutocompleteNovemberUsageCache();
    jest.restoreAllMocks();
    jest.clearAllMocks();
    limitImpl = async () => [];
  });

  afterEach(() => {
    invalidateAutocompleteNovemberUsageCache();
    jest.restoreAllMocks();
  });

  test('queries readDb.select directly without a transaction and caches true and false', async () => {
    const spy = spyOnUsageSelect();
    limitImpl = async () => USAGE_ROW;

    await expect(hadAutocompleteUsageInNovember2026(101)).resolves.toBe(true);
    await expect(hadAutocompleteUsageInNovember2026(101)).resolves.toBe(true);

    limitImpl = async () => [];
    await expect(hadAutocompleteUsageInNovember2026(102)).resolves.toBe(false);
    await expect(hadAutocompleteUsageInNovember2026(102)).resolves.toBe(false);

    expect(spy.select).toHaveBeenCalledTimes(2);
    expect(spy.transaction).not.toHaveBeenCalled();
  });

  test('re-queries after the cache TTL expires', async () => {
    const spy = spyOnUsageSelect();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);

    await hadAutocompleteUsageInNovember2026(201);
    now.mockReturnValue(1_000_000 + AUTOCOMPLETE_NOVEMBER_USAGE_CACHE_TTL_MS - 1);
    await hadAutocompleteUsageInNovember2026(201);
    expect(spy.select).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000_000 + AUTOCOMPLETE_NOVEMBER_USAGE_CACHE_TTL_MS);
    await hadAutocompleteUsageInNovember2026(201);
    expect(spy.select).toHaveBeenCalledTimes(2);
  });

  test('bounds the cache and evicts the least recently used entry', async () => {
    const spy = spyOnUsageSelect();
    for (let id = 1; id <= AUTOCOMPLETE_NOVEMBER_USAGE_CACHE_MAX_ENTRIES + 2; id++) {
      await hadAutocompleteUsageInNovember2026(id);
    }

    await hadAutocompleteUsageInNovember2026(AUTOCOMPLETE_NOVEMBER_USAGE_CACHE_MAX_ENTRIES + 2);
    expect(spy.select).toHaveBeenCalledTimes(AUTOCOMPLETE_NOVEMBER_USAGE_CACHE_MAX_ENTRIES + 2);

    await hadAutocompleteUsageInNovember2026(1);
    expect(spy.select).toHaveBeenCalledTimes(AUTOCOMPLETE_NOVEMBER_USAGE_CACHE_MAX_ENTRIES + 3);
  });

  test('shares a single in-flight lookup across concurrent cold calls', async () => {
    const spy = spyOnUsageSelect();
    let resolveLimit: (rows: unknown[]) => void = () => {};
    limitImpl = () =>
      new Promise<unknown[]>(resolve => {
        resolveLimit = resolve;
      });

    const first = hadAutocompleteUsageInNovember2026(301);
    const second = hadAutocompleteUsageInNovember2026(301);
    expect(spy.select).toHaveBeenCalledTimes(1);

    resolveLimit(USAGE_ROW);
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
  });

  test('does not cache database errors and reports them to Sentry', async () => {
    const spy = spyOnUsageSelect();
    const error = new Error('db down');
    limitImpl = async () => {
      throw error;
    };

    await expect(hadAutocompleteUsageInNovember2026(401)).resolves.toBe(false);
    await expect(hadAutocompleteUsageInNovember2026(401)).resolves.toBe(false);

    expect(spy.select).toHaveBeenCalledTimes(2);
    expect(captureException).toHaveBeenCalledWith(error, {
      tags: { source: 'autocomplete_removed_notification' },
    });
  });

  test('invalidates a single user and the entire cache', async () => {
    const spy = spyOnUsageSelect();

    await hadAutocompleteUsageInNovember2026(501);
    await hadAutocompleteUsageInNovember2026(502);
    expect(spy.select).toHaveBeenCalledTimes(2);

    invalidateAutocompleteNovemberUsageCache(501);
    await hadAutocompleteUsageInNovember2026(501);
    await hadAutocompleteUsageInNovember2026(502);
    expect(spy.select).toHaveBeenCalledTimes(3);

    invalidateAutocompleteNovemberUsageCache();
    await hadAutocompleteUsageInNovember2026(501);
    await hadAutocompleteUsageInNovember2026(502);
    expect(spy.select).toHaveBeenCalledTimes(5);
  });

  test('prevents a stale in-flight lookup from repopulating the cache after invalidation', async () => {
    const spy = spyOnUsageSelect();
    const resolvers: Array<(rows: unknown[]) => void> = [];
    limitImpl = () =>
      new Promise<unknown[]>(resolve => {
        resolvers.push(resolve);
      });

    const stale = hadAutocompleteUsageInNovember2026(601);
    invalidateAutocompleteNovemberUsageCache(601);
    const fresh = hadAutocompleteUsageInNovember2026(601);
    expect(spy.select).toHaveBeenCalledTimes(2);

    resolvers[0]?.(USAGE_ROW);
    await expect(stale).resolves.toBe(true);

    resolvers[1]?.([]);
    await expect(fresh).resolves.toBe(false);

    await expect(hadAutocompleteUsageInNovember2026(601)).resolves.toBe(false);
    expect(spy.select).toHaveBeenCalledTimes(2);
  });
});
