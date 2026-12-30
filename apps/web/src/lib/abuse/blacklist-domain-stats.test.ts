import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { DrizzleClient } from '@kilocode/db/client';
import {
  EMAIL_HOST_COUNTS_CACHE_MAX_ENTRIES,
  EMAIL_HOST_COUNTS_CACHE_TTL_MS,
  EMAIL_HOST_COUNTS_MAX_CACHED_HOSTS,
  countUsersByEmailHost,
  invalidateEmailHostCountsCache,
  type EmailHostCount,
} from './blacklist-domain-stats';

type DatabaseClient = DrizzleClient['db'];

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeDb(loader: (call: number) => Promise<EmailHostCount[]> | EmailHostCount[]): {
  db: DatabaseClient;
  calls: () => number;
} {
  let calls = 0;
  const db = {
    select: () => ({
      from: () => ({
        groupBy: () => {
          calls += 1;
          return Promise.resolve().then(() => loader(calls));
        },
      }),
    }),
  } as unknown as DatabaseClient;
  return { db, calls: () => calls };
}

const sampleRows: EmailHostCount[] = [
  { email_host: 'example.com', has_local_part: true, count: 3 },
];

let now = 1_000_000;

beforeEach(() => {
  now = 1_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  invalidateEmailHostCountsCache();
});

afterEach(() => {
  invalidateEmailHostCountsCache();
  jest.restoreAllMocks();
});

describe('countUsersByEmailHost cache', () => {
  it('serves cache hits strictly before the TTL boundary and re-queries at expiry', async () => {
    expect(EMAIL_HOST_COUNTS_CACHE_TTL_MS).toBe(60_000);
    const { db, calls } = createFakeDb(() => sampleRows);

    await expect(countUsersByEmailHost(db)).resolves.toEqual(sampleRows);
    expect(calls()).toBe(1);

    now += EMAIL_HOST_COUNTS_CACHE_TTL_MS - 1;
    await expect(countUsersByEmailHost(db)).resolves.toEqual(sampleRows);
    expect(calls()).toBe(1);

    now += 1;
    await expect(countUsersByEmailHost(db)).resolves.toEqual(sampleRows);
    expect(calls()).toBe(2);
  });

  it('coalesces concurrent misses for the same database client', async () => {
    const pending = deferred<EmailHostCount[]>();
    const { db, calls } = createFakeDb(() => pending.promise);

    const first = countUsersByEmailHost(db);
    const second = countUsersByEmailHost(db);
    await Promise.resolve();
    expect(calls()).toBe(1);

    pending.resolve(sampleRows);
    await expect(Promise.all([first, second])).resolves.toEqual([sampleRows, sampleRows]);
    expect(calls()).toBe(1);
  });

  it('does not cache failures and clears the in-flight entry for retry', async () => {
    const { db, calls } = createFakeDb(call => {
      if (call === 1) throw new Error('database unavailable');
      return sampleRows;
    });

    await expect(countUsersByEmailHost(db)).rejects.toThrow('database unavailable');
    await expect(countUsersByEmailHost(db)).resolves.toEqual(sampleRows);
    expect(calls()).toBe(2);
  });

  it('keys cached results by database client reference', async () => {
    const replicaRows: EmailHostCount[] = [
      { email_host: 'replica.example', has_local_part: true, count: 1 },
    ];
    const primaryRows: EmailHostCount[] = [
      { email_host: 'primary.example', has_local_part: true, count: 2 },
    ];
    const replica = createFakeDb(() => replicaRows);
    const primary = createFakeDb(() => primaryRows);

    await expect(countUsersByEmailHost(replica.db)).resolves.toEqual(replicaRows);
    await expect(countUsersByEmailHost(primary.db)).resolves.toEqual(primaryRows);
    await expect(countUsersByEmailHost(replica.db)).resolves.toEqual(replicaRows);
    await expect(countUsersByEmailHost(primary.db)).resolves.toEqual(primaryRows);
    expect(replica.calls()).toBe(1);
    expect(primary.calls()).toBe(1);
  });

  it('evicts the least recently used database client beyond the max entry count', async () => {
    expect(EMAIL_HOST_COUNTS_CACHE_MAX_ENTRIES).toBe(2);
    const first = createFakeDb(() => sampleRows);
    const second = createFakeDb(() => sampleRows);
    const third = createFakeDb(() => sampleRows);

    await countUsersByEmailHost(first.db);
    await countUsersByEmailHost(second.db);
    // Refresh first so second becomes the least recently used entry.
    await countUsersByEmailHost(first.db);
    await countUsersByEmailHost(third.db);

    await countUsersByEmailHost(first.db);
    await countUsersByEmailHost(third.db);
    expect(first.calls()).toBe(1);
    expect(third.calls()).toBe(1);

    await countUsersByEmailHost(second.db);
    expect(second.calls()).toBe(2);
  });

  it('returns oversized host lists completely without caching them', async () => {
    const row: EmailHostCount = {
      email_host: 'large.example',
      has_local_part: true,
      count: 1,
    };
    const oversized = new Array<EmailHostCount>(EMAIL_HOST_COUNTS_MAX_CACHED_HOSTS + 1).fill(row);
    const { db, calls } = createFakeDb(() => oversized);

    const first = await countUsersByEmailHost(db);
    const second = await countUsersByEmailHost(db);

    expect(first).toHaveLength(EMAIL_HOST_COUNTS_MAX_CACHED_HOSTS + 1);
    expect(second).toHaveLength(EMAIL_HOST_COUNTS_MAX_CACHED_HOSTS + 1);
    expect(calls()).toBe(2);
  });

  it('invalidates cached results explicitly', async () => {
    const { db, calls } = createFakeDb(() => sampleRows);

    await countUsersByEmailHost(db);
    invalidateEmailHostCountsCache();
    await countUsersByEmailHost(db);

    expect(calls()).toBe(2);
  });

  it('lets stale in-flight results neither populate nor overwrite a newer generation', async () => {
    const stale = deferred<EmailHostCount[]>();
    const freshRows: EmailHostCount[] = [
      { email_host: 'fresh.example', has_local_part: true, count: 2 },
    ];
    const staleRows: EmailHostCount[] = [
      { email_host: 'stale.example', has_local_part: true, count: 1 },
    ];
    const { db, calls } = createFakeDb(call => (call === 1 ? stale.promise : freshRows));

    const staleCall = countUsersByEmailHost(db);
    await Promise.resolve();
    invalidateEmailHostCountsCache();

    await expect(countUsersByEmailHost(db)).resolves.toEqual(freshRows);
    expect(calls()).toBe(2);

    stale.resolve(staleRows);
    await expect(staleCall).resolves.toEqual(staleRows);
    await expect(countUsersByEmailHost(db)).resolves.toEqual(freshRows);
    expect(calls()).toBe(2);
  });

  it('keeps a newer in-flight query when a stale query rejects after invalidation', async () => {
    const stale = deferred<EmailHostCount[]>();
    const fresh = deferred<EmailHostCount[]>();
    const freshRows: EmailHostCount[] = [
      { email_host: 'fresh.example', has_local_part: true, count: 2 },
    ];
    const { db, calls } = createFakeDb(call => (call === 1 ? stale.promise : fresh.promise));

    const staleCall = countUsersByEmailHost(db);
    await Promise.resolve();
    invalidateEmailHostCountsCache();

    const freshCall = countUsersByEmailHost(db);
    const joinedCall = countUsersByEmailHost(db);
    await Promise.resolve();
    expect(calls()).toBe(2);

    stale.reject(new Error('stale failure'));
    await expect(staleCall).rejects.toThrow('stale failure');

    fresh.resolve(freshRows);
    await expect(Promise.all([freshCall, joinedCall])).resolves.toEqual([freshRows, freshRows]);
    expect(calls()).toBe(2);
  });
});
