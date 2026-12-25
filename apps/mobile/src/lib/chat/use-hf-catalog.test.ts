import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  cachedSmallestDownload,
  clearSmallestDownloadCache,
  invalidateSmallestDownload,
  seedSmallestDownloadCache,
  smallestDownloadKey,
} from './hf-smallest-batch';
import { type HfListedModel } from './hf-catalog';
import { fetchHfModelDetail, useHfSmallestDownloads } from './use-hf-catalog';

const fetchMock = vi.hoisted(() => vi.fn<typeof fetch>());
vi.stubGlobal('fetch', fetchMock);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

vi.mock('expo-device', () => ({ totalMemory: 8_000_000_000 }));
vi.mock('expo-file-system', () => ({
  Paths: { availableDiskSpace: 8_000_000_000 },
}));
vi.mock('./gguf-models', () => ({
  useGgufModels: () => ({ models: [], download: null }),
}));

const REVISION = 'a'.repeat(40);
const sha = (digit: string) => digit.repeat(64);
const SIZE = 1_000_000_000;

const repo = (siblings: readonly unknown[]) => ({
  id: 'acme/Tiny-Chat-GGUF',
  sha: REVISION,
  gated: false,
  downloads: 1200,
  likes: 30,
  pipeline_tag: 'text-generation',
  cardData: { license: 'apache-2.0' },
  gguf: { total: 500_000_000, context_length: 32_768 },
  siblings,
});

const TREE = [
  {
    type: 'file',
    path: 'Tiny-Chat-Q4_K_M.gguf',
    size: SIZE,
    lfs: { oid: sha('1') },
  },
];

beforeEach(() => {
  fetchMock.mockReset();
  clearSmallestDownloadCache();
});

afterEach(() => {
  clearSmallestDownloadCache();
});

describe('fetching a Hugging Face model detail', () => {
  it('parses runnable GGUF files from repository siblings in one request', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json(
        repo([
          {
            rfilename: 'Tiny-Chat-Q4_K_M.gguf',
            size: 320_000_000,
            lfs: { sha256: sha('1'), size: 320_000_000 },
          },
          {
            rfilename: 'Tiny-Chat-Q8_0.gguf',
            lfs: { sha256: sha('2'), size: 560_000_000 },
          },
          {
            rfilename: 'mmproj-Tiny-Chat-F16.gguf',
            size: 200_000_000,
            lfs: { sha256: sha('3'), size: 200_000_000 },
          },
        ])
      )
    );

    const detail = await fetchHfModelDetail('acme/Tiny-Chat-GGUF', new AbortController().signal);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://huggingface.co/api/models/acme/Tiny-Chat-GGUF?blobs=true'
    );
    expect(detail.quants.map(quant => quant.label)).toEqual(['Q4_K_M', 'Q8_0']);
    expect(detail.quants[0]?.model.projector?.sha256).toBe(sha('3'));
    expect(cachedSmallestDownload('acme/Tiny-Chat-GGUF', 500_000_000)).toEqual({
      hit: true,
      value: 520_000_000,
    });
  });

  it('falls back to the recursive tree only when sibling blob metadata is absent', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json(repo([{ rfilename: 'Tiny-Chat-Q4_K_M.gguf' }])))
      .mockResolvedValueOnce(Response.json(TREE));

    const detail = await fetchHfModelDetail('acme/Tiny-Chat-GGUF', new AbortController().signal);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `https://huggingface.co/api/models/acme/Tiny-Chat-GGUF/tree/${REVISION}?recursive=true`
    );
    expect(detail.quants.map(quant => quant.label)).toEqual(['Q4_K_M']);
  });

  it('falls back when repository siblings carry no runnable GGUF files', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json(repo([{ rfilename: 'README.md', size: 10 }])))
      .mockResolvedValueOnce(Response.json(TREE));

    const detail = await fetchHfModelDetail('acme/Tiny-Chat-GGUF', new AbortController().signal);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(detail.quants.map(quant => quant.label)).toEqual(['Q4_K_M']);
  });
});

describe('catalog row sizes', () => {
  it('resolves from seeded cache or list estimates without per-row tree requests', () => {
    fetchMock.mockResolvedValue(Response.json([]));
    const first: HfListedModel = {
      id: 'acme/Tiny-Chat-GGUF',
      downloads: 10,
      likes: 2,
      parameters: 500_000_000,
      smallestBytes: 300_000_000,
      vision: false,
    };
    const second: HfListedModel = {
      id: 'acme/Second-GGUF',
      downloads: 5,
      likes: 1,
      parameters: 1_000_000_000,
      smallestBytes: 200_000_000,
      vision: false,
    };
    const models = [first, second];
    let observed: ReadonlyMap<string, number | undefined> = new Map();

    function Probe() {
      observed = useHfSmallestDownloads(models);
      return null;
    }

    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    act(() => {
      renderer = TestRenderer.create(createElement(Probe));
    });
    const firstKey = smallestDownloadKey(first.id, first.parameters);
    const secondKey = smallestDownloadKey(second.id, second.parameters);
    expect(observed.get(firstKey)).toBe(300_000_000);
    expect(observed.get(secondKey)).toBe(200_000_000);

    act(() => {
      seedSmallestDownloadCache(first.id, TREE, 500_000_000);
    });
    expect(observed.get(firstKey)).toBe(SIZE);
    expect(observed.get(secondKey)).toBe(200_000_000);

    act(() => {
      invalidateSmallestDownload(first.id);
    });
    expect(observed.get(firstKey)).toBe(300_000_000);
    expect(fetchMock).not.toHaveBeenCalled();

    act(() => {
      renderer?.unmount();
    });
  });
});
