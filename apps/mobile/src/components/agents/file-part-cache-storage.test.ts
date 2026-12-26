import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as UrlAuthorityModule from '@/lib/url-authority';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { __resetTempFileRegistryForTests, reapTempFiles } from '@/lib/temp-file-registry';

import {
  __resetFilePartCacheStorageForTests,
  captureFilePartCacheFence,
  writeFilePartCacheData,
} from './file-part-cache-storage';
import {
  clearPreviewCopyCache,
  FILE_PART_PREVIEW_CACHE_TTL_MS,
  storePreviewCopy,
} from './file-part-preview-cache';

const fileSystem = vi.hoisted(() => {
  const files = new Map<string, string>();
  const deleted: string[] = [];
  const writeBehaviors: ((file: { uri: string }) => Promise<void>)[] = [];
  let directoryExists = false;

  const baseUriOf = (value: unknown): string | undefined => {
    if (typeof value === 'string') {
      return value;
    }
    const candidate = (value as { uri?: unknown } | undefined)?.uri;
    return typeof candidate === 'string' ? candidate : undefined;
  };

  const Directory = vi.fn(function DirectoryMock(base: unknown, name: string) {
    const directoryUri = `${baseUriOf(base) ?? ''}/${name}`;
    return {
      uri: directoryUri,
      create: vi.fn(() => {
        directoryExists = true;
      }),
      get exists() {
        return directoryExists;
      },
      list: () => [...files.keys()].filter(existing => existing.startsWith(`${directoryUri}/`)),
      delete: vi.fn(() => {
        for (const existing of files.keys()) {
          if (existing.startsWith(`${directoryUri}/`)) {
            files.delete(existing);
          }
        }
        directoryExists = false;
      }),
    };
  });

  const File = vi.fn(function FileMock(directoryOrUri: unknown, filename?: string) {
    const baseUri = baseUriOf(directoryOrUri) ?? 'file:///cache/session-file-parts';
    const uri = filename === undefined ? baseUri : `${baseUri}/${filename}`;
    const behavior = writeBehaviors.shift();
    const instance = {
      uri,
      get exists() {
        return files.has(uri);
      },
      write(content: string) {
        files.set(uri, content);
        return behavior === undefined ? Promise.resolve() : behavior(instance);
      },
      writeSync(content: string) {
        files.set(uri, content);
      },
      textSync() {
        return files.get(uri) ?? '';
      },
      delete() {
        deleted.push(uri);
        files.delete(uri);
      },
    };
    return instance;
  });

  return {
    Directory,
    File,
    Paths: { cache: { uri: 'file:///cache' } },
    files,
    deleted,
    writeBehaviors,
    reset() {
      files.clear();
      deleted.length = 0;
      writeBehaviors.length = 0;
      directoryExists = false;
    },
  };
});

vi.mock('expo-file-system', () => ({
  Directory: fileSystem.Directory,
  File: fileSystem.File,
  Paths: fileSystem.Paths,
}));

vi.mock('@/lib/url-authority', async importOriginal => {
  const actual = await importOriginal<typeof UrlAuthorityModule>();
  return {
    ...actual,
    isAllowedArtifactUrl: (url: string) => url.startsWith('https://example.test/'),
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  clearPreviewCopyCache();
  fileSystem.reset();
  setSignOutActive(false);
  __resetTempFileRegistryForTests();
  __resetFilePartCacheStorageForTests();
});

afterEach(() => {
  setSignOutActive(false);
});

describe('file-part-cache-storage ownership', () => {
  it('does not delete a concurrent write destination when one failing write cleans up', async () => {
    const first = Promise.withResolvers<undefined>();
    const second = Promise.withResolvers<undefined>();
    fileSystem.writeBehaviors.push(
      () => first.promise,
      () => second.promise
    );

    const firstWrite = writeFilePartCacheData({
      base64: 'QUJD',
      cacheFilename: () => 'shared-report.pdf',
    });
    const secondWrite = writeFilePartCacheData({
      base64: 'REVG',
      cacheFilename: () => 'shared-report.pdf',
    });
    const uri = 'file:///cache/session-file-parts/shared-report.pdf';
    expect(fileSystem.files.has(uri)).toBe(true);

    first.reject(new Error('disk full'));
    await expect(firstWrite).rejects.toThrow('disk full');
    expect(fileSystem.deleted).not.toContain(uri);
    expect(fileSystem.files.has(uri)).toBe(true);

    second.resolve(undefined);
    await expect(secondWrite).resolves.toEqual({
      status: 'written',
      file: expect.objectContaining({ uri }),
    });
    expect(fileSystem.files.has(uri)).toBe(true);
  });

  it('releases cache ownership when the temp reaper deletes a registered file', async () => {
    const filename = 'reaped-report.pdf';
    const uri = `file:///cache/session-file-parts/${filename}`;
    const written = await writeFilePartCacheData({
      base64: 'QUJD',
      cacheFilename: () => filename,
      registerTemp: true,
    });
    expect(written.status).toBe('written');
    expect(fileSystem.files.has(uri)).toBe(true);

    reapTempFiles({ all: true });
    expect(fileSystem.files.has(uri)).toBe(false);
    expect(fileSystem.deleted).toEqual([uri]);

    fileSystem.writeBehaviors.push(() => {
      setSignOutActive(true);
      return Promise.resolve();
    });
    const stale = await writeFilePartCacheData({
      base64: 'REVG',
      fence: captureFilePartCacheFence(),
      cacheFilename: () => filename,
    });
    expect(stale.status).toBe('stale');
    expect(fileSystem.deleted).toEqual([uri, uri]);
    expect(fileSystem.files.has(uri)).toBe(false);
  });

  it('releases cache ownership when the preview cache prunes an expired copy', async () => {
    vi.useFakeTimers();
    try {
      const filename = 'preview-expired.txt';
      const uri = `file:///cache/session-file-parts/${filename}`;
      const written = await writeFilePartCacheData({
        base64: 'QUJD',
        cacheFilename: () => filename,
      });
      expect(written.status).toBe('written');
      storePreviewCopy(
        {
          partId: 'part-1',
          url: 'https://example.test/preview-expired.txt',
          epoch: 0,
          untrusted: false,
        },
        uri
      );

      vi.setSystemTime(Date.now() + FILE_PART_PREVIEW_CACHE_TTL_MS + 1);
      storePreviewCopy(
        {
          partId: 'part-2',
          url: 'https://example.test/fresh-note.txt',
          epoch: 0,
          untrusted: false,
        },
        'file:///cache/session-file-parts/fresh-note.txt'
      );
      expect(fileSystem.files.has(uri)).toBe(false);
      expect(fileSystem.deleted).toEqual([uri]);

      fileSystem.writeBehaviors.push(() => {
        setSignOutActive(true);
        return Promise.resolve();
      });
      const stale = await writeFilePartCacheData({
        base64: 'REVG',
        fence: captureFilePartCacheFence(),
        cacheFilename: () => filename,
      });
      expect(stale.status).toBe('stale');
      expect(fileSystem.deleted).toEqual([uri, uri]);
      expect(fileSystem.files.has(uri)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases cache ownership when the preview cache deletes an evicted copy', async () => {
    const filename = 'preview-note.txt';
    const uri = `file:///cache/session-file-parts/${filename}`;
    const written = await writeFilePartCacheData({
      base64: 'QUJD',
      cacheFilename: () => filename,
    });
    expect(written.status).toBe('written');
    storePreviewCopy(
      {
        partId: 'part-1',
        url: 'https://example.test/preview-note.txt',
        epoch: 0,
        untrusted: false,
      },
      uri
    );

    clearPreviewCopyCache();
    expect(fileSystem.files.has(uri)).toBe(false);
    expect(fileSystem.deleted).toEqual([uri]);

    fileSystem.writeBehaviors.push(() => {
      setSignOutActive(true);
      return Promise.resolve();
    });
    const stale = await writeFilePartCacheData({
      base64: 'REVG',
      fence: captureFilePartCacheFence(),
      cacheFilename: () => filename,
    });
    expect(stale.status).toBe('stale');
    expect(fileSystem.deleted).toEqual([uri, uri]);
    expect(fileSystem.files.has(uri)).toBe(false);
  });
});
