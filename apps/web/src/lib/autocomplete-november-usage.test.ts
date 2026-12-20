import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { captureException } from '@sentry/nextjs';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  AUTOCOMPLETE_NOVEMBER_USAGE_CACHE_MAX_ENTRIES,
  AUTOCOMPLETE_NOVEMBER_USAGE_CACHE_TTL_MS,
  AUTOCOMPLETE_NOVEMBER_USAGE_QUERY_TIMEOUT_MS,
  hadAutocompleteUsageInNovember2026,
  invalidateAutocompleteNovemberUsageCache,
} from './autocomplete-november-usage';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

let rowsImpl: () => Promise<unknown[]> = async () => [];

function spyOnUsageSelect() {
  const toSQL = jest.fn(() => ({ sql: 'select day from usage_daily limit 1', params: [] }));
  const limit = jest.fn(() => ({ toSQL }));
  const where = jest.fn(() => ({ limit }));
  const innerJoin = jest.fn(() => ({ where }));
  const from = jest.fn(() => ({ innerJoin }));
  const select = jest.spyOn(readDb, 'select').mockImplementation((() => ({
    from,
  })) as unknown as typeof readDb.select);
  const query = jest.fn((_config: unknown) => rowsImpl().then(rows => ({ rows })));
  const release = jest.fn();
  const connect = jest
    .spyOn(readDb.$client, 'connect')
    .mockImplementation((() =>
      Promise.resolve({ query, release })) as unknown as typeof readDb.$client.connect);
  const transaction = jest.spyOn(readDb, 'transaction');
  return { select, transaction, connect, query, release };
}

const USAGE_ROW = [{ day: '2026-11-15' }];

const flushPromises = () => new Promise<void>(resolve => setImmediate(resolve));

describe('hadAutocompleteUsageInNovember2026', () => {
  beforeEach(() => {
    invalidateAutocompleteNovemberUsageCache();
    jest.restoreAllMocks();
    jest.clearAllMocks();
    rowsImpl = async () => [];
  });

  afterEach(() => {
    invalidateAutocompleteNovemberUsageCache();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test('queries readDb directly without a transaction and caches true and false', async () => {
    const spy = spyOnUsageSelect();
    rowsImpl = async () => USAGE_ROW;

    await expect(hadAutocompleteUsageInNovember2026(101)).resolves.toBe(true);
    await expect(hadAutocompleteUsageInNovember2026(101)).resolves.toBe(true);

    rowsImpl = async () => [];
    await expect(hadAutocompleteUsageInNovember2026(102)).resolves.toBe(false);
    await expect(hadAutocompleteUsageInNovember2026(102)).resolves.toBe(false);

    expect(spy.select).toHaveBeenCalledTimes(2);
    expect(spy.connect).toHaveBeenCalledTimes(2);
    expect(spy.query).toHaveBeenCalledTimes(2);
    expect(spy.release).toHaveBeenCalledTimes(2);
    expect(spy.release).toHaveBeenNthCalledWith(1);
    expect(spy.release).toHaveBeenNthCalledWith(2);
    expect(spy.transaction).not.toHaveBeenCalled();
  });

  test('aborts a hung read at the client-side timeout and destroys its connection', async () => {
    jest.useFakeTimers();
    const spy = spyOnUsageSelect();
    rowsImpl = () => new Promise<unknown[]>(() => {});

    const pending = hadAutocompleteUsageInNovember2026(801);
    await jest.advanceTimersByTimeAsync(AUTOCOMPLETE_NOVEMBER_USAGE_QUERY_TIMEOUT_MS);
    await expect(pending).resolves.toBe(false);

    expect(spy.release).toHaveBeenCalledWith(true);
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(new Error('Query read timeout'), {
      tags: { source: 'autocomplete_removed_notification' },
    });

    rowsImpl = async () => USAGE_ROW;
    await expect(hadAutocompleteUsageInNovember2026(801)).resolves.toBe(true);
    expect(spy.query).toHaveBeenCalledTimes(2);
  });

  test('destroys a connection checked out after the read already timed out', async () => {
    jest.useFakeTimers();
    const spy = spyOnUsageSelect();
    let resolveConnect: (client: { query: jest.Mock; release: jest.Mock }) => void = () => {};
    const client = { query: jest.fn(), release: jest.fn() };
    spy.connect.mockImplementation(
      (() =>
        new Promise(resolve => {
          resolveConnect = resolve;
        })) as unknown as typeof readDb.$client.connect
    );

    const pending = hadAutocompleteUsageInNovember2026(802);
    await jest.advanceTimersByTimeAsync(AUTOCOMPLETE_NOVEMBER_USAGE_QUERY_TIMEOUT_MS);
    await expect(pending).resolves.toBe(false);

    resolveConnect(client);
    await Promise.resolve();
    expect(client.release).toHaveBeenCalledWith(true);
    expect(client.query).not.toHaveBeenCalled();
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
    let resolveRows: (rows: unknown[]) => void = () => {};
    rowsImpl = () =>
      new Promise<unknown[]>(resolve => {
        resolveRows = resolve;
      });

    const first = hadAutocompleteUsageInNovember2026(301);
    const second = hadAutocompleteUsageInNovember2026(301);
    expect(spy.select).toHaveBeenCalledTimes(1);
    await flushPromises();
    expect(spy.query).toHaveBeenCalledTimes(1);

    resolveRows(USAGE_ROW);
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
  });

  test('does not cache database errors and reports them to Sentry', async () => {
    const spy = spyOnUsageSelect();
    const error = new Error('db down');
    rowsImpl = async () => {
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
    rowsImpl = () =>
      new Promise<unknown[]>(resolve => {
        resolvers.push(resolve);
      });

    const stale = hadAutocompleteUsageInNovember2026(601);
    invalidateAutocompleteNovemberUsageCache(601);
    const fresh = hadAutocompleteUsageInNovember2026(601);
    expect(spy.select).toHaveBeenCalledTimes(2);
    await flushPromises();

    resolvers[0]?.(USAGE_ROW);
    await expect(stale).resolves.toBe(true);

    resolvers[1]?.([]);
    await expect(fresh).resolves.toBe(false);

    await expect(hadAutocompleteUsageInNovember2026(601)).resolves.toBe(false);
    expect(spy.select).toHaveBeenCalledTimes(2);
  });

  test("per-user invalidation does not suppress another user's in-flight cache write", async () => {
    const spy = spyOnUsageSelect();
    const resolvers: Array<(rows: unknown[]) => void> = [];
    rowsImpl = () =>
      new Promise<unknown[]>(resolve => {
        resolvers.push(resolve);
      });

    const invalidated = hadAutocompleteUsageInNovember2026(701);
    const unrelated = hadAutocompleteUsageInNovember2026(702);
    expect(spy.select).toHaveBeenCalledTimes(2);

    invalidateAutocompleteNovemberUsageCache(701);
    await flushPromises();

    resolvers[1]?.(USAGE_ROW);
    await expect(unrelated).resolves.toBe(true);
    await expect(hadAutocompleteUsageInNovember2026(702)).resolves.toBe(true);
    expect(spy.select).toHaveBeenCalledTimes(2);

    resolvers[0]?.([]);
    await expect(invalidated).resolves.toBe(false);

    rowsImpl = async () => [];
    await expect(hadAutocompleteUsageInNovember2026(701)).resolves.toBe(false);
    expect(spy.select).toHaveBeenCalledTimes(3);
  });
});
