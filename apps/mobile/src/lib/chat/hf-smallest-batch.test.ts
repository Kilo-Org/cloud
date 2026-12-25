/* eslint-disable max-lines -- the batch suite shares one fetch harness across concurrency, invalidation, and cache checks. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  cachedSmallestDownload,
  clearSmallestDownloadCache,
  invalidateSmallestDownload,
  loadSmallestDownloads,
  seedSmallestDownloadCache,
  SMALLEST_CACHE_MAX_ENTRIES,
  SMALLEST_CACHE_TTL_MS,
  SMALLEST_CONCURRENCY,
  smallestDownloadKey,
  subscribeSmallestDownloads,
} from './hf-smallest-batch';

const fetchMock = vi.hoisted(() => vi.fn<typeof fetch>());
vi.stubGlobal('fetch', fetchMock);

// 1 GB clears the Q4_K_M parameter-size filter for both 500M and 2B parameter repos.
const SIZE = 1_000_000_000;
const TREE = [
  {
    type: 'file',
    path: 'Model-Q4_K_M.gguf',
    size: SIZE,
    lfs: { oid: 'a'.repeat(64) },
  },
];

const okResponse = () => Response.json(TREE);
const request = (id: string, parameters?: number) => ({ id, parameters });

const rejectOnAbort = (init: RequestInit | undefined, reject: (reason: Error) => void): void =>
  init?.signal?.addEventListener('abort', () => {
    reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  });

const fetchUrl = (input: RequestInfo | URL): string => {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
};

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(() => Promise.resolve(okResponse()));
  clearSmallestDownloadCache();
});

afterEach(() => {
  vi.useRealTimers();
  clearSmallestDownloadCache();
});

describe('loading smallest-file metadata for a batch', () => {
  it('caps concurrent tree requests at the batch limit', async () => {
    const pending: (() => void)[] = [];
    let active = 0;
    let peak = 0;
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>(resolve => {
          active += 1;
          peak = Math.max(peak, active);
          pending.push(() => {
            active -= 1;
            resolve(okResponse());
          });
        })
    );
    const requests = Array.from({ length: 10 }, (_, index) =>
      request(`acme/model-${index}`, index % 2 === 0 ? 1_000_000_000 : undefined)
    );

    const batch = loadSmallestDownloads(requests);
    expect(fetchMock).toHaveBeenCalledTimes(SMALLEST_CONCURRENCY);
    expect(peak).toBe(SMALLEST_CONCURRENCY);

    while (pending.length > 0) {
      for (const release of pending.splice(0)) {
        release();
      }
      const tick = Promise.withResolvers<undefined>();
      setTimeout(tick.resolve, 0);
      // eslint-disable-next-line no-await-in-loop -- each turn starts the next queued wave
      await tick.promise;
    }
    const results = await batch;

    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(peak).toBe(SMALLEST_CONCURRENCY);
    expect(results.get(smallestDownloadKey('acme/model-9', undefined))).toBe(SIZE);
  });

  it('deduplicates repeated keys across rows, concurrent batches, and cached calls', async () => {
    const shared = request('acme/shared', 2_000_000_000);

    const [first, second] = await Promise.all([
      loadSmallestDownloads([shared, shared]),
      loadSmallestDownloads([shared]),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first.get(smallestDownloadKey(shared.id, shared.parameters))).toBe(SIZE);
    expect(second.get(smallestDownloadKey(shared.id, shared.parameters))).toBe(SIZE);

    const cached = await loadSmallestDownloads([shared]);
    expect(cached.get(smallestDownloadKey(shared.id, shared.parameters))).toBe(SIZE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries retryable Hugging Face failures and caches the successful answer', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ error: 'busy' }, { status: 500 }))
      .mockResolvedValueOnce(Response.json({ error: 'busy' }, { status: 503 }))
      .mockImplementationOnce(() => Promise.resolve(okResponse()));

    const results = await loadSmallestDownloads([request('acme/retry')]);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(results.get(smallestDownloadKey('acme/retry', undefined))).toBe(SIZE);
  });

  it('settles a non-retryable failure without poisoning the cache', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'gone' }, { status: 404 }));

    const failed = await loadSmallestDownloads([request('acme/gone')]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(failed.has(smallestDownloadKey('acme/gone', undefined))).toBe(true);
    expect(failed.get(smallestDownloadKey('acme/gone', undefined))).toBe(undefined);

    const recovered = await loadSmallestDownloads([request('acme/gone')]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(recovered.get(smallestDownloadKey('acme/gone', undefined))).toBe(SIZE);
  });

  it('skips queued requests immediately when the batch is aborted', async () => {
    const started = vi.fn();
    fetchMock.mockImplementation((_url, init) => {
      started();
      return new Promise<Response>((_resolve, reject) => {
        rejectOnAbort(init, reject);
      });
    });
    const controller = new AbortController();
    const requests = Array.from({ length: 10 }, (_, index) => request(`acme/abort-${index}`));

    const batch = loadSmallestDownloads(requests, { signal: controller.signal });
    expect(started).toHaveBeenCalledTimes(SMALLEST_CONCURRENCY);
    controller.abort();
    const results = await batch;

    expect(started).toHaveBeenCalledTimes(SMALLEST_CONCURRENCY);
    for (const item of requests) {
      const key = smallestDownloadKey(item.id, item.parameters);
      expect(results.has(key)).toBe(true);
      expect(results.get(key)).toBe(undefined);
    }
  });

  it('keeps a shared fetch alive when one of two batches aborts', async () => {
    const pending: ((response: Response) => void)[] = [];
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise<Response>((resolve, reject) => {
          rejectOnAbort(init, reject);
          pending.push(resolve);
        })
    );
    const controller = new AbortController();
    const shared = request('acme/shared-abort', 1_000_000_000);
    const key = smallestDownloadKey(shared.id, shared.parameters);

    const first = loadSmallestDownloads([shared], { signal: controller.signal });
    const second = loadSmallestDownloads([shared]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    controller.abort();
    const firstResults = await first;
    expect(firstResults.get(key)).toBe(undefined);

    pending[0]?.(okResponse());
    const secondResults = await second;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(secondResults.get(key)).toBe(SIZE);
  });

  it('publishes each row as it settles without waiting for a slow request', async () => {
    const pending = new Map<string, (response: Response) => void>();
    fetchMock.mockImplementation(
      (url, init) =>
        new Promise<Response>((resolve, reject) => {
          rejectOnAbort(init, reject);
          pending.set(fetchUrl(url), resolve);
        })
    );
    const slow = request('acme/slow');
    const fast = request('acme/fast');
    const slowKey = smallestDownloadKey(slow.id, slow.parameters);
    const fastKey = smallestDownloadKey(fast.id, fast.parameters);
    const fastPublished = Promise.withResolvers<undefined>();
    const settled: [string, number | undefined][] = [];

    const batch = loadSmallestDownloads([slow, fast], {
      onResult: (key, value) => {
        settled.push([key, value]);
        if (key === fastKey) {
          fastPublished.resolve(undefined);
        }
      },
    });
    expect(pending.size).toBe(2);
    const fastResolver = [...pending].find(([url]) => url.includes('/acme/fast/'))?.[1];
    if (fastResolver === undefined) {
      throw new Error('the fast request did not start');
    }

    fastResolver(okResponse());
    await fastPublished.promise;
    expect(settled).toEqual([[fastKey, SIZE]]);
    expect(settled.some(([key]) => key === slowKey)).toBe(false);

    const slowResolver = [...pending].find(([url]) => url.includes('/acme/slow/'))?.[1];
    if (slowResolver === undefined) {
      throw new Error('the slow request did not start');
    }
    slowResolver(okResponse());
    const results = await batch;
    expect(settled).toEqual([
      [fastKey, SIZE],
      [slowKey, SIZE],
    ]);
    expect(results.get(fastKey)).toBe(SIZE);
    expect(results.get(slowKey)).toBe(SIZE);
  });

  it('publishes cached rows while another row is still in flight', async () => {
    const cached = request('acme/cached');
    await loadSmallestDownloads([cached]);
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          rejectOnAbort(init, reject);
        })
    );
    const hung = request('acme/hung');
    const cachedKey = smallestDownloadKey(cached.id, cached.parameters);
    const hungKey = smallestDownloadKey(hung.id, hung.parameters);
    const settled: [string, number | undefined][] = [];
    const controller = new AbortController();

    const batch = loadSmallestDownloads([cached, hung], {
      signal: controller.signal,
      onResult: (key, value) => {
        settled.push([key, value]);
      },
    });
    expect(settled).toEqual([[cachedKey, SIZE]]);

    controller.abort();
    await batch;
    expect(settled).toEqual([
      [cachedKey, SIZE],
      [hungKey, undefined],
    ]);
  });

  it('starts a fresh fetch when a new batch arrives right after an aborted one', async () => {
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          rejectOnAbort(init, reject);
        })
    );
    const controller = new AbortController();
    const shared = request('acme/restarted-after-abort', 1_000_000_000);
    const key = smallestDownloadKey(shared.id, shared.parameters);

    const first = loadSmallestDownloads([shared], { signal: controller.signal });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    controller.abort();
    const second = loadSmallestDownloads([shared]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [firstResults, secondResults] = await Promise.all([first, second]);
    expect(firstResults.get(key)).toBe(undefined);
    expect(secondResults.get(key)).toBe(SIZE);
  });
});

describe('the smallest-file cache', () => {
  it('expires entries after the TTL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    await loadSmallestDownloads([request('acme/ttl')]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(SMALLEST_CACHE_TTL_MS - 1);
    await loadSmallestDownloads([request('acme/ttl')]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2);
    await loadSmallestDownloads([request('acme/ttl')]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used entry at the size bound', async () => {
    const requests = Array.from({ length: SMALLEST_CACHE_MAX_ENTRIES }, (_, index) =>
      request(`acme/lru-${index}`)
    );
    const [first, second] = requests;
    if (first === undefined || second === undefined) {
      throw new Error('the cache bound must leave two requests to check');
    }
    await loadSmallestDownloads(requests);
    expect(fetchMock).toHaveBeenCalledTimes(SMALLEST_CACHE_MAX_ENTRIES);

    await loadSmallestDownloads([first]);
    expect(fetchMock).toHaveBeenCalledTimes(SMALLEST_CACHE_MAX_ENTRIES);

    await loadSmallestDownloads([request(`acme/lru-${SMALLEST_CACHE_MAX_ENTRIES}`)]);
    expect(fetchMock).toHaveBeenCalledTimes(SMALLEST_CACHE_MAX_ENTRIES + 1);

    await loadSmallestDownloads([first]);
    expect(fetchMock).toHaveBeenCalledTimes(SMALLEST_CACHE_MAX_ENTRIES + 1);

    await loadSmallestDownloads([second]);
    expect(fetchMock).toHaveBeenCalledTimes(SMALLEST_CACHE_MAX_ENTRIES + 2);
  });

  it('invalidates one repository or the whole cache', async () => {
    await loadSmallestDownloads([
      request('acme/first', 1),
      request('acme/first', undefined),
      request('acme/second'),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    invalidateSmallestDownload('acme/first');
    await loadSmallestDownloads([request('acme/first', 1), request('acme/second')]);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    clearSmallestDownloadCache();
    await loadSmallestDownloads([request('acme/second')]);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('reuses a tree already seeded by a model detail query', async () => {
    seedSmallestDownloadCache('acme/seeded', TREE, 500_000_000);

    const results = await loadSmallestDownloads([request('acme/seeded', 500_000_000)]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(results.get(smallestDownloadKey('acme/seeded', 500_000_000))).toBe(SIZE);
  });

  it('reads seeded answers synchronously and notifies subscribers on seed or invalidation', () => {
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribeSmallestDownloads(listener);
    try {
      expect(cachedSmallestDownload('acme/live', 500_000_000)).toEqual({ hit: false });

      seedSmallestDownloadCache('acme/live', TREE, 500_000_000);
      expect(cachedSmallestDownload('acme/live', 500_000_000)).toEqual({
        hit: true,
        value: SIZE,
      });
      expect(listener).toHaveBeenCalledTimes(1);

      invalidateSmallestDownload('acme/live');
      expect(cachedSmallestDownload('acme/live', 500_000_000)).toEqual({ hit: false });
      expect(listener).toHaveBeenCalledTimes(2);

      seedSmallestDownloadCache('acme/live', TREE, 500_000_000);
      clearSmallestDownloadCache();
      expect(cachedSmallestDownload('acme/live', 500_000_000)).toEqual({ hit: false });
      expect(listener).toHaveBeenCalledTimes(4);
    } finally {
      unsubscribe();
    }
  });
});
