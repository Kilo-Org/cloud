import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type HfListedModel, smallestDownloadBytes } from './hf-catalog';
import {
  clearSmallestDownloadCache,
  fetchHfModelDetail,
  invalidateSmallestDownload,
  recordSmallestDownloadReads,
  resolveSmallestDownloads,
  seedSmallestDownloadCache,
  SMALLEST_CACHE_MAX_ENTRIES,
  SMALLEST_CACHE_TTL_MS,
  smallestDownloadKey,
} from './hf-smallest-batch';

const fetchMock = vi.hoisted(() => vi.fn<typeof fetch>());
vi.stubGlobal('fetch', fetchMock);

const REVISION = 'a'.repeat(40);
const sha = (digit: string) => digit.repeat(64);
// 1 GB clears the Q4_K_M parameter-size filter for the 500M parameter repo.
const SIZE = 1_000_000_000;
const file = (path: string, size: number, digit: string) => ({
  type: 'file',
  path,
  size,
  lfs: { oid: sha(digit), size },
});
const TREE = [file('Model-Q4_K_M.gguf', SIZE, 'a')];
const REPO = {
  id: 'acme/Tiny-Chat-GGUF',
  sha: REVISION,
  gated: false,
  downloads: 1200,
  likes: 30,
  pipeline_tag: 'text-generation',
  cardData: { license: 'apache-2.0' },
  gguf: { total: 500_000_000, context_length: 32_768, chat_template: '{% if tools %}' },
  siblings: [
    { rfilename: '.gitattributes', size: 120 },
    { rfilename: '.gitkeep', size: 0 },
    { rfilename: 'imatrix-Tiny.gguf', size: 13_642_656 },
    { rfilename: 'README.md' },
    { rfilename: 'Model-Q4_K_M.gguf', size: SIZE, lfs: { sha256: sha('a') } },
  ],
};

const okResponse = () => Response.json(TREE);
const listed = (
  id: string,
  parameters: number | undefined,
  derivedSize: number | undefined
): HfListedModel => ({
  id,
  downloads: 0,
  likes: 0,
  parameters,
  vision: false,
  smallestDownloadBytes: derivedSize,
});

const resolved = (models: readonly HfListedModel[], id: string, parameters: number | undefined) =>
  resolveSmallestDownloads(models).get(smallestDownloadKey(id, parameters));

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

describe('loading a model detail', () => {
  it('uses blob metadata from siblings in a single request and seeds exact sizes', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(REPO));

    const detail = await fetchHfModelDetail(REPO.id, new AbortController().signal);

    // Non-LFS and empty placeholder siblings must not trigger a tree fallback.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(fetchUrl(fetchMock.mock.calls[0]?.[0] ?? ''));
    expect(url.origin).toBe('https://huggingface.co');
    expect(url.pathname).toBe('/api/models/acme/Tiny-Chat-GGUF');
    expect(url.searchParams.get('blobs')).toBe('true');
    expect(detail.quants.map(quant => [quant.label, quant.model.sizeBytes])).toEqual([
      ['Q4_K_M', SIZE],
    ]);

    const key = smallestDownloadKey(REPO.id, 500_000_000);
    const sizes = resolveSmallestDownloads([listed(REPO.id, 500_000_000, SIZE + 7)]);
    expect(sizes.get(key)).toBe(SIZE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to the recursive tree only when siblings lack blob metadata', async () => {
    fetchMock
      .mockResolvedValueOnce(
        Response.json({
          ...REPO,
          siblings: [{ rfilename: 'Model-Q4_K_M.gguf' }],
        })
      )
      .mockResolvedValueOnce(okResponse());

    const detail = await fetchHfModelDetail(REPO.id, new AbortController().signal);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchUrl(fetchMock.mock.calls[1]?.[0] ?? '')).toBe(
      `https://huggingface.co/api/models/acme/Tiny-Chat-GGUF/tree/${REVISION}?recursive=true`
    );
    expect(detail.quants.map(quant => quant.label)).toEqual(['Q4_K_M']);
    expect(resolved([listed(REPO.id, undefined, 1)], REPO.id, undefined)).toBe(SIZE);
  });

  it('falls back when a non-LFS runnable sibling has an invalid blob size', async () => {
    fetchMock
      .mockResolvedValueOnce(
        Response.json({
          ...REPO,
          siblings: [{ rfilename: 'Model-Q4_K_M.gguf', size: null }],
        })
      )
      .mockResolvedValueOnce(okResponse());

    const detail = await fetchHfModelDetail(REPO.id, new AbortController().signal);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchUrl(fetchMock.mock.calls[1]?.[0] ?? '')).toBe(
      `https://huggingface.co/api/models/acme/Tiny-Chat-GGUF/tree/${REVISION}?recursive=true`
    );
    expect(detail.quants.map(quant => quant.label)).toEqual(['Q4_K_M']);
  });

  it('classifies a missing repository and propagates an abort', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'gone' }, { status: 404 }));
    await expect(fetchHfModelDetail(REPO.id, new AbortController().signal)).rejects.toMatchObject({
      name: 'HfRequestError',
      status: 404,
    });

    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          rejectOnAbort(init, reject);
        })
    );
    const controller = new AbortController();
    const pending = fetchHfModelDetail(REPO.id, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('resolving smallest-file metadata synchronously', () => {
  it('derives sizes from listed models with no network and prefers seeded exact sizes', () => {
    const model = listed('acme/model', 500_000_000, SIZE + 7);

    expect(resolved([model], model.id, 500_000_000)).toBe(SIZE + 7);
    expect(fetchMock).not.toHaveBeenCalled();

    seedSmallestDownloadCache(model.id, TREE, 500_000_000);
    expect(resolved([model], model.id, 500_000_000)).toBe(SIZE);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not fetch rows the list could not size', () => {
    const model = listed('acme/fallback', undefined, undefined);

    expect(resolved([model], model.id, undefined)).toBe(undefined);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('expires entries after the TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const model = listed('acme/ttl', undefined, SIZE + 7);
    const key = smallestDownloadKey(model.id, undefined);

    seedSmallestDownloadCache(model.id, TREE, undefined);
    expect(resolveSmallestDownloads([model]).get(key)).toBe(SIZE);

    vi.advanceTimersByTime(SMALLEST_CACHE_TTL_MS - 1);
    expect(resolveSmallestDownloads([model]).get(key)).toBe(SIZE);

    vi.advanceTimersByTime(2);
    expect(resolveSmallestDownloads([model]).get(key)).toBe(SIZE + 7);
  });

  it('evicts the least recently used entry at the size bound', () => {
    const first = listed('acme/lru-0', undefined, SIZE + 7);
    const second = listed('acme/lru-1', undefined, SIZE + 7);
    for (let index = 0; index < SMALLEST_CACHE_MAX_ENTRIES; index += 1) {
      seedSmallestDownloadCache(`acme/lru-${index}`, TREE, undefined);
    }

    // Displaying the first entry records its recency after commit.
    recordSmallestDownloadReads([first]);
    seedSmallestDownloadCache('acme/lru-new', TREE, undefined);

    expect(resolved([first], first.id, undefined)).toBe(SIZE);
    expect(resolved([second], second.id, undefined)).toBe(SIZE + 7);
  });

  it('does not mutate eviction order while resolving during render', () => {
    const first = listed('acme/pure-0', undefined, SIZE + 7);
    const second = listed('acme/pure-1', undefined, SIZE + 7);
    for (let index = 0; index < SMALLEST_CACHE_MAX_ENTRIES; index += 1) {
      seedSmallestDownloadCache(`acme/pure-${index}`, TREE, undefined);
    }

    // A pure lookup must not refresh recency or drop expired entries.
    expect(resolved([first], first.id, undefined)).toBe(SIZE);
    seedSmallestDownloadCache('acme/pure-new', TREE, undefined);

    expect(resolved([first], first.id, undefined)).toBe(SIZE + 7);
    expect(resolved([second], second.id, undefined)).toBe(SIZE);
  });

  it('invalidates one repository or the whole cache', () => {
    const first = listed('acme/first', 1, 42);
    const firstUnsized = listed('acme/first', undefined, 42);
    const second = listed('acme/second', undefined, 42);

    seedSmallestDownloadCache('acme/first', TREE, 1);
    seedSmallestDownloadCache('acme/first', TREE, undefined);
    seedSmallestDownloadCache('acme/second', TREE, undefined);

    invalidateSmallestDownload('acme/first');
    const models = [first, firstUnsized, second];
    expect(resolved(models, first.id, 1)).toBe(42);
    expect(resolved(models, firstUnsized.id, undefined)).toBe(42);
    expect(resolved(models, second.id, undefined)).toBe(SIZE);

    clearSmallestDownloadCache();
    expect(resolved([second], second.id, undefined)).toBe(42);
  });
});

describe('the size a list entry is rated by', () => {
  it('is the smallest quantization, not a smaller draft model', () => {
    expect(
      smallestDownloadBytes(
        [
          file('Big-27B-FastMTP-32K.gguf', 903_453_952, '1'),
          file('Big-27B-Q4_K_P.gguf', 17_923_393_664, '2'),
          file('Big-27B-IQ2_M.gguf', 10_319_906_944, '3'),
        ],
        27_000_000_000
      )
    ).toBe(10_319_906_944);
  });

  it('is unknown when every single file is auxiliary or implausibly small', () => {
    expect(
      smallestDownloadBytes(
        [
          file('Model-27B-Q4_K_M-00001-of-00002.gguf', 9_000_000_000, '1'),
          file('Model-27B-Q4_K_M-00002-of-00002.gguf', 8_000_000_000, '2'),
          file('mtp-Model-27B-Q4_0.gguf', 1_680_271_776, '3'),
          file('Model-27B-Q8_0.gguf', 100_000_000, '4'),
        ],
        27_000_000_000
      )
    ).toBe(undefined);
  });

  it('adds the projector the smallest quantization downloads with', () => {
    expect(
      smallestDownloadBytes([
        file('Vis-Q4_K_M.gguf', 500, '1'),
        file('mmproj-Vis-F16.gguf', 300, '2'),
        file('mmproj-Vis-Q4_K_M.gguf', 100, '3'),
      ])
    ).toBe(600);
  });

  it('sizes unnamed and unlisted quantization labels from their actual bytes', () => {
    expect(smallestDownloadBytes([file('ggml-model.gguf', 250, '1')])).toBe(250);
    expect(smallestDownloadBytes([file('Odd-Q9_0.gguf', 180, '1')])).toBe(180);
  });

  it('is unknown for a repository with only split files', () => {
    expect(smallestDownloadBytes([file('Big-Q4_K_M-00001-of-00002.gguf', 500, '1')])).toBe(
      undefined
    );
  });

  it('still validates every runnable GGUF entry while skipping other tree entries', () => {
    const tree = [
      { type: 'directory', path: 'folder.gguf', size: 0 },
      { type: 'file', path: 'README.md', size: 10, oid: 'x' },
      { type: 'file', path: 'Invalid-Size.gguf', size: 1.5, lfs: { oid: sha('1') } },
      { type: 'file', path: 'Invalid-Oid.gguf', size: 500, lfs: { oid: 'abc' } },
      { type: 'file', path: 'Zero-Size.gguf', size: 0, lfs: { oid: sha('2') } },
      file('Valid-Q4_K_M.gguf', 700, '3'),
      file('Smaller-Q8_0.gguf', 600, '4'),
    ];
    expect(smallestDownloadBytes(tree)).toBe(600);
    expect(() => smallestDownloadBytes({ type: 'file' })).toThrow();
  });
});
