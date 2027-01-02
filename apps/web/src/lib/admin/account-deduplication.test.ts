import {
  ACCOUNT_DEDUPLICATION_CACHE_MAX_ENTRIES,
  ACCOUNT_DEDUPLICATION_CACHE_TTL_MS,
  ACCOUNT_DEDUPLICATION_MAX_CACHED_GROUPS,
  getCachedDuplicateGroupSummaries,
  invalidateAccountDeduplicationCache,
  type AccountDeduplicationSummary,
} from './account-deduplication';

function makeSummary(...emails: string[]): AccountDeduplicationSummary {
  return {
    kind: 'groups',
    groups: emails.map(normalized_email => ({
      normalized_email,
      account_count: 2,
      has_unblocked: true,
    })),
  };
}

const FIRST_SUMMARY = makeSummary('a@example.com');
const SECOND_SUMMARY = makeSummary('b@example.com');
const OVERFLOW_SUMMARY: AccountDeduplicationSummary = { kind: 'overflow' };

describe('account deduplication summary cache', () => {
  beforeEach(() => {
    invalidateAccountDeduplicationCache();
  });

  afterEach(() => {
    invalidateAccountDeduplicationCache();
  });

  it('bounds the cache configuration for memory safety', () => {
    expect(ACCOUNT_DEDUPLICATION_CACHE_MAX_ENTRIES).toBe(1);
    expect(ACCOUNT_DEDUPLICATION_MAX_CACHED_GROUPS).toBe(20_000);
    expect(ACCOUNT_DEDUPLICATION_CACHE_TTL_MS).toBe(60_000);
  });

  it('serves cached summaries before TTL expiry and reloads at the exact boundary', async () => {
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);

    try {
      const loader = jest
        .fn()
        .mockResolvedValueOnce(FIRST_SUMMARY)
        .mockResolvedValueOnce(SECOND_SUMMARY)
        .mockResolvedValueOnce(FIRST_SUMMARY);

      await expect(getCachedDuplicateGroupSummaries(loader)).resolves.toEqual(FIRST_SUMMARY);
      expect(loader).toHaveBeenCalledTimes(1);

      now += ACCOUNT_DEDUPLICATION_CACHE_TTL_MS - 1;
      await expect(getCachedDuplicateGroupSummaries(loader)).resolves.toEqual(FIRST_SUMMARY);
      expect(loader).toHaveBeenCalledTimes(1);

      now += 1;
      await expect(getCachedDuplicateGroupSummaries(loader)).resolves.toEqual(SECOND_SUMMARY);
      expect(loader).toHaveBeenCalledTimes(2);

      now += ACCOUNT_DEDUPLICATION_CACHE_TTL_MS - 1;
      await expect(getCachedDuplicateGroupSummaries(loader)).resolves.toEqual(SECOND_SUMMARY);
      expect(loader).toHaveBeenCalledTimes(2);

      now += 1;
      await expect(getCachedDuplicateGroupSummaries(loader)).resolves.toEqual(FIRST_SUMMARY);
      expect(loader).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('caches overflow sentinels for the TTL window', async () => {
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);

    try {
      const loader = jest
        .fn()
        .mockResolvedValueOnce(OVERFLOW_SUMMARY)
        .mockResolvedValueOnce(FIRST_SUMMARY);

      await expect(getCachedDuplicateGroupSummaries(loader)).resolves.toEqual(OVERFLOW_SUMMARY);
      expect(loader).toHaveBeenCalledTimes(1);

      now += ACCOUNT_DEDUPLICATION_CACHE_TTL_MS - 1;
      await expect(getCachedDuplicateGroupSummaries(loader)).resolves.toEqual(OVERFLOW_SUMMARY);
      expect(loader).toHaveBeenCalledTimes(1);

      now += 1;
      await expect(getCachedDuplicateGroupSummaries(loader)).resolves.toEqual(FIRST_SUMMARY);
      expect(loader).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('shares one in-flight load across concurrent misses', async () => {
    let resolveLoad!: (value: AccountDeduplicationSummary) => void;
    const loader = jest.fn(
      () =>
        new Promise<AccountDeduplicationSummary>(resolve => {
          resolveLoad = resolve;
        })
    );

    const firstPromise = getCachedDuplicateGroupSummaries(loader);
    const secondPromise = getCachedDuplicateGroupSummaries(loader);
    await Promise.resolve();
    expect(loader).toHaveBeenCalledTimes(1);

    resolveLoad(FIRST_SUMMARY);
    await expect(Promise.all([firstPromise, secondPromise])).resolves.toEqual([
      FIRST_SUMMARY,
      FIRST_SUMMARY,
    ]);

    await expect(getCachedDuplicateGroupSummaries(loader)).resolves.toEqual(FIRST_SUMMARY);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('removes rejected in-flight loads so subsequent reads retry and cache the result', async () => {
    const failure = new Error('summary query failed');
    const rejectedLoader = jest.fn(async () => {
      throw failure;
    });
    const recoveredLoader = jest.fn(async () => SECOND_SUMMARY);

    const firstPromise = getCachedDuplicateGroupSummaries(rejectedLoader);
    const concurrentPromise = getCachedDuplicateGroupSummaries(rejectedLoader);

    await Promise.all([
      expect(firstPromise).rejects.toBe(failure),
      expect(concurrentPromise).rejects.toBe(failure),
    ]);
    expect(rejectedLoader).toHaveBeenCalledTimes(1);

    await expect(getCachedDuplicateGroupSummaries(recoveredLoader)).resolves.toEqual(
      SECOND_SUMMARY
    );
    expect(recoveredLoader).toHaveBeenCalledTimes(1);

    await expect(getCachedDuplicateGroupSummaries(recoveredLoader)).resolves.toEqual(
      SECOND_SUMMARY
    );
    expect(recoveredLoader).toHaveBeenCalledTimes(1);
  });

  it('turns synchronous loader throws into rejected loads that can retry', async () => {
    const failure = new Error('synchronous summary failure');
    const throwingLoader = () => {
      throw failure;
    };

    await expect(getCachedDuplicateGroupSummaries(throwingLoader)).rejects.toBe(failure);
    await expect(getCachedDuplicateGroupSummaries(async () => SECOND_SUMMARY)).resolves.toEqual(
      SECOND_SUMMARY
    );
  });

  it('does not remove a newer in-flight load when a stale load rejects after invalidation', async () => {
    let rejectStale!: (reason: Error) => void;
    const staleLoader = jest.fn(
      () =>
        new Promise<AccountDeduplicationSummary>((_, reject) => {
          rejectStale = reject;
        })
    );
    let resolveNewer!: (value: AccountDeduplicationSummary) => void;
    const newerLoader = jest.fn(
      () =>
        new Promise<AccountDeduplicationSummary>(resolve => {
          resolveNewer = resolve;
        })
    );
    const fallbackLoader = jest.fn(async () => SECOND_SUMMARY);

    const stalePromise = getCachedDuplicateGroupSummaries(staleLoader);
    await Promise.resolve();
    expect(staleLoader).toHaveBeenCalledTimes(1);

    invalidateAccountDeduplicationCache();

    const newerPromise = getCachedDuplicateGroupSummaries(newerLoader);
    await Promise.resolve();
    expect(newerLoader).toHaveBeenCalledTimes(1);

    const failure = new Error('stale summary load failed');
    rejectStale(failure);
    await expect(stalePromise).rejects.toBe(failure);

    const joinedPromise = getCachedDuplicateGroupSummaries(fallbackLoader);
    await Promise.resolve();
    expect(fallbackLoader).not.toHaveBeenCalled();

    resolveNewer(FIRST_SUMMARY);
    await expect(joinedPromise).resolves.toEqual(FIRST_SUMMARY);
    await expect(newerPromise).resolves.toEqual(FIRST_SUMMARY);
    expect(newerLoader).toHaveBeenCalledTimes(1);
    expect(fallbackLoader).not.toHaveBeenCalled();
  });

  it('does not cache in-flight loads started before invalidation', async () => {
    let resolveFirst!: (value: AccountDeduplicationSummary) => void;
    const firstLoader = jest.fn(
      () =>
        new Promise<AccountDeduplicationSummary>(resolve => {
          resolveFirst = resolve;
        })
    );
    const newerLoader = jest.fn(async () => FIRST_SUMMARY);

    const firstPromise = getCachedDuplicateGroupSummaries(firstLoader);
    await Promise.resolve();
    expect(firstLoader).toHaveBeenCalledTimes(1);

    invalidateAccountDeduplicationCache();

    const newerPromise = getCachedDuplicateGroupSummaries(newerLoader);
    await Promise.resolve();
    expect(newerLoader).toHaveBeenCalledTimes(1);

    resolveFirst(SECOND_SUMMARY);
    await expect(firstPromise).resolves.toEqual(SECOND_SUMMARY);
    await expect(newerPromise).resolves.toEqual(FIRST_SUMMARY);

    await expect(getCachedDuplicateGroupSummaries(newerLoader)).resolves.toEqual(FIRST_SUMMARY);
    expect(newerLoader).toHaveBeenCalledTimes(1);
  });

  it('drops the cached summary on explicit invalidation', async () => {
    const loader = jest
      .fn()
      .mockResolvedValueOnce(FIRST_SUMMARY)
      .mockResolvedValueOnce(SECOND_SUMMARY);

    await expect(getCachedDuplicateGroupSummaries(loader)).resolves.toEqual(FIRST_SUMMARY);
    await expect(getCachedDuplicateGroupSummaries(loader)).resolves.toEqual(FIRST_SUMMARY);
    expect(loader).toHaveBeenCalledTimes(1);

    invalidateAccountDeduplicationCache();

    await expect(getCachedDuplicateGroupSummaries(loader)).resolves.toEqual(SECOND_SUMMARY);
    expect(loader).toHaveBeenCalledTimes(2);
  });
});
