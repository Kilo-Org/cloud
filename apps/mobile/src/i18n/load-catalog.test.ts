import { beforeEach, describe, expect, it, vi } from 'vitest';

import { lazyCatalogBackend } from './index';
import { isCatalogAssetId, readCatalogAssetAsync } from './load-catalog';

const state = vi.hoisted(() => ({
  fromModule: vi.fn(),
  downloadAsync: vi.fn(),
  text: vi.fn(),
  moduleIds: [] as number[],
  fileUris: [] as string[],
  catalogs: { hi: vi.fn() },
}));

vi.mock('expo-asset', () => ({
  Asset: { fromModule: state.fromModule },
}));

vi.mock('expo-file-system', () => ({
  File: class {
    constructor(uri: string) {
      state.fileUris.push(uri);
    }

    // oxlint-disable-next-line eslint/class-methods-use-this -- mock mirrors expo-file-system's File instance API.
    text() {
      return state.text();
    }
  },
}));

vi.mock('./catalogs', () => ({
  CATALOG_LOADERS: state.catalogs,
}));

function readThroughBackend(language: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- i18next's backend read contract is callback-based.
    lazyCatalogBackend.read(language, 'translation', (error, value) => {
      if (error) {
        reject(error instanceof Error ? error : new Error('catalog read failed'));
        return;
      }
      resolve(value);
    });
  });
}

beforeEach(() => {
  state.fromModule.mockReset().mockImplementation((id: number) => {
    state.moduleIds.push(id);
    return {
      downloadAsync: state.downloadAsync,
      localUri: 'file:///cache/catalog.txt',
      uri: 'asset://catalog',
    };
  });
  state.downloadAsync.mockReset().mockResolvedValue(undefined);
  state.text.mockReset();
  state.moduleIds.length = 0;
  state.fileUris.length = 0;
  state.catalogs.hi.mockReset();
});

describe('isCatalogAssetId', () => {
  it('accepts finite numeric Metro asset IDs only', () => {
    for (const id of [0, 1, 42]) {
      expect(isCatalogAssetId(id)).toBe(true);
    }
    for (const value of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '42',
      null,
      undefined,
      {},
      [],
      true,
    ]) {
      expect(isCatalogAssetId(value)).toBe(false);
    }
  });
});

describe('readCatalogAssetAsync', () => {
  it('downloads the asset and parses its JSON object', async () => {
    state.text.mockResolvedValue(JSON.stringify({ greeting: 'नमस्ते' }));

    await expect(readCatalogAssetAsync(42)).resolves.toEqual({ greeting: 'नमस्ते' });
    expect(state.moduleIds).toEqual([42]);
    expect(state.downloadAsync).toHaveBeenCalledOnce();
    expect(state.fileUris).toEqual(['file:///cache/catalog.txt']);
  });

  it('falls back to the asset URI when no local URI is available', async () => {
    state.fromModule.mockReturnValue({
      downloadAsync: state.downloadAsync,
      localUri: null,
      uri: 'asset://catalog',
    });
    state.text.mockResolvedValue(JSON.stringify({ greeting: 'नमस्ते' }));

    await expect(readCatalogAssetAsync(7)).resolves.toEqual({ greeting: 'नमस्ते' });
    expect(state.fileUris).toEqual(['asset://catalog']);
  });

  it('rejects malformed JSON', async () => {
    state.text.mockResolvedValue('{not json');

    await expect(readCatalogAssetAsync(42)).rejects.toBeInstanceOf(SyntaxError);
  });

  it.each(['null', '[]', '"text"', '42'])('rejects non-object catalog JSON (%s)', async content => {
    state.text.mockResolvedValue(content);

    await expect(readCatalogAssetAsync(42)).rejects.toThrow(
      'catalog asset must contain a JSON object'
    );
  });

  it('propagates a read failure', async () => {
    state.text.mockRejectedValue(new Error('disk read failed'));

    await expect(readCatalogAssetAsync(42)).rejects.toThrow('disk read failed');
  });

  it('retries a transient download failure', async () => {
    state.downloadAsync.mockRejectedValueOnce(new Error('network blip'));
    state.text.mockResolvedValue(JSON.stringify({ greeting: 'नमस्ते' }));

    await expect(readCatalogAssetAsync(42)).resolves.toEqual({ greeting: 'नमस्ते' });
    expect(state.downloadAsync).toHaveBeenCalledTimes(2);
  });

  it('retries a transient file read failure', async () => {
    state.text
      .mockRejectedValueOnce(new Error('file busy'))
      .mockResolvedValue(JSON.stringify({ greeting: 'नमस्ते' }));

    await expect(readCatalogAssetAsync(42)).resolves.toEqual({ greeting: 'नमस्ते' });
    expect(state.text).toHaveBeenCalledTimes(2);
  });
});

describe('lazyCatalogBackend', () => {
  it('returns a parsed catalog object synchronously when the loader supplies JSON', async () => {
    state.catalogs.hi.mockReturnValue({ greeting: 'नमस्ते' });

    await expect(readThroughBackend('hi')).resolves.toEqual({ greeting: 'नमस्ते' });
    expect(state.fromModule).not.toHaveBeenCalled();
  });

  it('reads a numeric asset ID through expo-asset and expo-file-system', async () => {
    state.catalogs.hi.mockReturnValue(42);
    state.text.mockResolvedValue(JSON.stringify({ greeting: 'नमस्ते' }));

    await expect(readThroughBackend('hi')).resolves.toEqual({ greeting: 'नमस्ते' });
    expect(state.moduleIds).toEqual([42]);
  });

  it('reports an asset read failure through the backend callback', async () => {
    state.catalogs.hi.mockReturnValue(42);
    state.text.mockResolvedValue('[]');

    await expect(readThroughBackend('hi')).rejects.toThrow(
      'catalog asset must contain a JSON object'
    );
  });

  it('reports a synchronous loader failure through the backend callback', async () => {
    state.catalogs.hi.mockImplementation(() => {
      throw new Error('broken catalog');
    });

    await expect(readThroughBackend('hi')).rejects.toThrow('broken catalog');
  });
});
