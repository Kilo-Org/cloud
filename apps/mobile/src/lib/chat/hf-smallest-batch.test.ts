import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HfRequestError } from './hf-request';
import {
  clearSmallestDownloadCache,
  createSmallestDownloadBatcher,
  invalidateSmallestDownload,
  loadHfModelDetail,
  loadRepoGgufFiles,
  loadSmallestDownloads,
  SMALLEST_CACHE_MAX_ENTRIES,
  SMALLEST_CACHE_TTL_MS,
  SMALLEST_CONCURRENCY,
  SMALLEST_PUBLISH_WINDOW_MS,
  smallestDownloadKey,
} from './hf-smallest-batch';

const fetchMock = vi.hoisted(() => vi.fn<typeof fetch>());
vi.stubGlobal('fetch', fetchMock);

const REPO = 'acme/Tiny-Chat-GGUF';
const REVISION = 'b'.repeat(40);
const OTHER_REVISION = 'c'.repeat(40);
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

const REPO_INFO = {
  id: REPO,
  sha: REVISION,
  gated: false,
  downloads: 1_200,
  likes: 30,
  pipeline_tag: 'text-generation',
  cardData: { license: 'apache-2.0' },
  gguf: { total: 1_000_000_000, context_length: 32_768 },
};

const okResponse = () => Response.json(TREE);
const request = (id: string, parameters?: number, sha?: string) => ({
  id,
  parameters,
  ...(sha === undefined ? {} : { sha }),
});
const treeUrl = (id: string, revision: string) =>
  `https://huggingface.co/api/models/${id}/tree/${revision}?recursive=true`;
const repoUrl = (id: string) => `https://huggingface.co/api/models/${id}`;
const treeRequestUrls = () =>
  fetchMock.mock.calls.map(([input]) => fetchUrl(input)).filter(url => url.includes('/tree/'));

const mockRepoAndTree = (tree: () => Promise<Response> = () => Promise.resolve(okResponse())) =>
  fetchMock.mockImplementation(input => {
    const url = fetchUrl(input);
    if (url === repoUrl(REPO)) {
      return Promise.resolve(Response.json(REPO_INFO));
    }
    if (url === treeUrl(REPO, REVISION)) {
      return tree();
    }
    return Promise.reject(new Error(`unexpected request: ${url}`));
  });

const rejectOnAbort = (init: RequestInit | undefined, reject: (reason: Error) => void): void =>
  init?.signal?.addEventListener('abort', () => {
    reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  });

function fetchUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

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
    expect(fetchMock).toHaveBeenCalledTimes(2);

    invalidateSmallestDownload('acme/first');
    await loadSmallestDownloads([request('acme/first', 1), request('acme/second')]);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    clearSmallestDownloadCache();
    await loadSmallestDownloads([request('acme/second')]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('drops every cached revision when one repository is invalidated', async () => {
    await loadSmallestDownloads([
      request(REPO, 1_000_000_000, REVISION),
      request(REPO, 2_000_000_000, OTHER_REVISION),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    invalidateSmallestDownload(REPO);
    await loadSmallestDownloads([
      request(REPO, 1_000_000_000, REVISION),
      request(REPO, 2_000_000_000, OTHER_REVISION),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('drops an in-flight tree fetch on invalidation so later callers start fresh', async () => {
    const stale = Promise.withResolvers<Response>();
    const fresh = Promise.withResolvers<Response>();
    fetchMock
      .mockImplementationOnce(() => stale.promise)
      .mockImplementationOnce(() => fresh.promise);
    const signal = new AbortController().signal;

    const first = loadRepoGgufFiles(REPO, REVISION, signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    invalidateSmallestDownload(REPO);
    const second = loadRepoGgufFiles(REPO, REVISION, signal);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    stale.resolve(
      Response.json([
        {
          type: 'file',
          path: 'Stale-Q4_K_M.gguf',
          size: SIZE,
          lfs: { oid: 'a'.repeat(64) },
        },
      ])
    );

    const third = loadRepoGgufFiles(REPO, REVISION, signal);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fresh.resolve(okResponse());
    const [freshFiles, thirdFiles] = await Promise.all([second, third]);
    expect(freshFiles.map(file => file.path)).toEqual(['Model-Q4_K_M.gguf']);
    expect(thirdFiles).toBe(freshFiles);

    const cached = await loadRepoGgufFiles(REPO, REVISION, signal);
    expect(cached).toBe(freshFiles);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('drops in-flight tree fetches when the cache is cleared', async () => {
    const stale = Promise.withResolvers<Response>();
    const fresh = Promise.withResolvers<Response>();
    fetchMock
      .mockImplementationOnce(() => stale.promise)
      .mockImplementationOnce(() => fresh.promise);
    const signal = new AbortController().signal;

    const first = loadRepoGgufFiles(REPO, REVISION, signal);
    clearSmallestDownloadCache();
    const second = loadRepoGgufFiles(REPO, REVISION, signal);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    stale.resolve(okResponse());
    const third = loadRepoGgufFiles(REPO, REVISION, signal);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fresh.resolve(okResponse());
    const [secondFiles, thirdFiles] = await Promise.all([second, third]);
    expect(thirdFiles).toBe(secondFiles);
  });

  it('aborts a dropped in-flight tree fetch', async () => {
    fetchMock.mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          rejectOnAbort(init, reject);
        })
    );

    const invalidated = loadRepoGgufFiles(REPO, REVISION, new AbortController().signal);
    invalidateSmallestDownload(REPO);
    await expect(invalidated).rejects.toMatchObject({ name: 'AbortError' });

    const cleared = loadRepoGgufFiles('acme/second', REVISION, new AbortController().signal);
    clearSmallestDownloadCache();
    await expect(cleared).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('sharing repository trees across parameter counts and views', () => {
  it('shares one tree across parameter counts for the same revision', async () => {
    const tree = [
      {
        type: 'file',
        path: 'Model-Q4_K_M.gguf',
        size: 1_500_000_000,
        lfs: { oid: 'a'.repeat(64) },
      },
      {
        type: 'file',
        path: 'Model-Q8_0.gguf',
        size: 3_000_000_000,
        lfs: { oid: 'b'.repeat(64) },
      },
    ];
    fetchMock.mockResolvedValueOnce(Response.json(tree));

    const smaller = request(REPO, 2_000_000_000, REVISION);
    const larger = request(REPO, 4_000_000_000, REVISION);
    const results = await loadSmallestDownloads([smaller, larger]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(treeRequestUrls()).toEqual([treeUrl(REPO, REVISION)]);
    expect(results.get(smallestDownloadKey(REPO, 2_000_000_000))).toBe(1_500_000_000);
    expect(results.get(smallestDownloadKey(REPO, 4_000_000_000))).toBe(3_000_000_000);
  });

  it('reuses a cached tree for another parameter count and refetches a changed sha', async () => {
    const changed = [
      {
        type: 'file',
        path: 'Model-Q4_K_M.gguf',
        size: 2_000_000_000,
        lfs: { oid: 'd'.repeat(64) },
      },
    ];
    fetchMock
      .mockResolvedValueOnce(Response.json(TREE))
      .mockResolvedValueOnce(Response.json(changed));

    const first = await loadSmallestDownloads([request(REPO, 1_000_000_000, REVISION)]);
    const cached = await loadSmallestDownloads([request(REPO, 2_000_000_000, REVISION)]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first.get(smallestDownloadKey(REPO, 1_000_000_000))).toBe(SIZE);
    expect(cached.get(smallestDownloadKey(REPO, 2_000_000_000))).toBe(SIZE);

    const updated = await loadSmallestDownloads([request(REPO, 1_000_000_000, OTHER_REVISION)]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(treeRequestUrls()).toEqual([treeUrl(REPO, REVISION), treeUrl(REPO, OTHER_REVISION)]);
    expect(updated.get(smallestDownloadKey(REPO, 1_000_000_000))).toBe(2_000_000_000);
  });

  it('reuses a list tree when opening the model detail', async () => {
    mockRepoAndTree();

    const listed = await loadSmallestDownloads([request(REPO, 1_000_000_000, REVISION)]);
    expect(listed.get(smallestDownloadKey(REPO, 1_000_000_000))).toBe(SIZE);
    expect(treeRequestUrls()).toEqual([treeUrl(REPO, REVISION)]);

    const detail = await loadHfModelDetail(REPO, new AbortController().signal);

    expect(detail.id).toBe(REPO);
    expect(detail.revision).toBe(REVISION);
    expect(detail.quants.map(quant => quant.label)).toEqual(['Q4_K_M']);
    expect(treeRequestUrls()).toEqual([treeUrl(REPO, REVISION)]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reuses a detail tree when listing and returns the cached parsed files', async () => {
    mockRepoAndTree();

    const detail = await loadHfModelDetail(REPO, new AbortController().signal);
    expect(detail.quants.map(quant => quant.label)).toEqual(['Q4_K_M']);

    const files = await loadRepoGgufFiles(REPO, REVISION, new AbortController().signal);
    const again = await loadRepoGgufFiles(REPO, REVISION, new AbortController().signal);
    expect(files).toBe(again);
    expect(files.map(file => file.path)).toEqual(['Model-Q4_K_M.gguf']);

    const listed = await loadSmallestDownloads([request(REPO, 1_000_000_000, REVISION)]);
    expect(listed.get(smallestDownloadKey(REPO, 1_000_000_000))).toBe(SIZE);
    expect(treeRequestUrls()).toEqual([treeUrl(REPO, REVISION)]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent tree loads for the same repository revision', async () => {
    const pending = Promise.withResolvers<Response>();
    fetchMock.mockImplementationOnce(() => pending.promise);
    const signal = new AbortController().signal;

    const first = loadRepoGgufFiles(REPO, REVISION, signal);
    const second = loadRepoGgufFiles(REPO, REVISION, signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    pending.resolve(okResponse());
    const [firstFiles, secondFiles] = await Promise.all([first, second]);

    expect(firstFiles).toBe(secondFiles);
    expect(secondFiles.map(file => file.path)).toEqual(['Model-Q4_K_M.gguf']);
  });

  it('rejects model detail with the original tree error without caching it', async () => {
    let failTree = true;
    mockRepoAndTree(() =>
      failTree
        ? Promise.resolve(Response.json({ error: 'busy' }, { status: 503 }))
        : Promise.resolve(okResponse())
    );

    const failure = await loadHfModelDetail(REPO, new AbortController().signal).catch(
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(HfRequestError);
    expect((failure as HfRequestError).status).toBe(503);
    expect(treeRequestUrls()).toHaveLength(1);

    failTree = false;
    const detail = await loadHfModelDetail(REPO, new AbortController().signal);
    expect(detail.quants.map(quant => quant.label)).toEqual(['Q4_K_M']);
    expect(treeRequestUrls()).toHaveLength(2);
  });

  it('rejects an aborted tree load with AbortError without caching it', async () => {
    fetchMock.mockImplementationOnce(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          rejectOnAbort(init, reject);
        })
    );
    const controller = new AbortController();

    const pending = loadRepoGgufFiles(REPO, REVISION, controller.signal);
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(treeRequestUrls()).toEqual([treeUrl(REPO, REVISION)]);

    const files = await loadRepoGgufFiles(REPO, REVISION, new AbortController().signal);
    expect(treeRequestUrls()).toEqual([treeUrl(REPO, REVISION), treeUrl(REPO, REVISION)]);
    expect(files.map(file => file.path)).toEqual(['Model-Q4_K_M.gguf']);
  });
});

describe('coalescing settled row sizes', () => {
  it('commits a burst of results once per window with the latest value per key', () => {
    vi.useFakeTimers();
    const commits: ReadonlyMap<string, number | undefined>[] = [];
    const batcher = createSmallestDownloadBatcher({
      onCommit: updates => {
        commits.push(updates);
      },
    });

    batcher.add('a', 1);
    batcher.add('b', 2);
    batcher.add('a', 3);
    batcher.add('c', undefined);
    expect(commits).toHaveLength(0);

    vi.advanceTimersByTime(SMALLEST_PUBLISH_WINDOW_MS - 1);
    expect(commits).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(commits).toHaveLength(1);
    expect([...(commits[0] ?? [])]).toEqual([
      ['a', 3],
      ['b', 2],
      ['c', undefined],
    ]);

    batcher.add('d', 4);
    vi.advanceTimersByTime(SMALLEST_PUBLISH_WINDOW_MS);
    expect(commits).toHaveLength(2);
    expect(commits[1]?.get('d')).toBe(4);
  });

  it('flush commits pending results immediately and cancels the scheduled window', () => {
    vi.useFakeTimers();
    const onCommit = vi.fn<(updates: ReadonlyMap<string, number | undefined>) => void>();
    const batcher = createSmallestDownloadBatcher({ onCommit });

    batcher.add('a', 1);
    batcher.flush();
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit.mock.calls[0]?.[0]?.get('a')).toBe(1);

    batcher.flush();
    vi.advanceTimersByTime(SMALLEST_PUBLISH_WINDOW_MS * 2);
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it('dispose drops pending results and ignores later adds', () => {
    vi.useFakeTimers();
    const onCommit = vi.fn<(updates: ReadonlyMap<string, number | undefined>) => void>();
    const batcher = createSmallestDownloadBatcher({ onCommit });

    batcher.add('a', 1);
    batcher.dispose();
    batcher.add('b', 2);
    vi.advanceTimersByTime(SMALLEST_PUBLISH_WINDOW_MS * 2);

    expect(onCommit).not.toHaveBeenCalled();
  });
});
