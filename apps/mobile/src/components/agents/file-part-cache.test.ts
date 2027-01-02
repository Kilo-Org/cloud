/* eslint-disable max-lines -- cohesive unit suite for the file-part cache: capture, overwrite, resolve-failed, and hook-subscription paths share one mock harness */
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetFilePartCacheForTests,
  cacheFilePart,
  clearFilePartCache,
  clearFilePartRenewing,
  clearFilePartResolveFailed,
  type FilePartCacheEntry,
  getEarliestRenewableExpiresAt,
  getFilePartCacheEntry,
  getFilePartRenewDueInMs,
  hasActiveFilePartSubscribers,
  hasAnyActiveFilePartSubscribers,
  isFilePartRenewDue,
  isUsableFilePartUrl,
  listDueFilePartCacheEntries,
  listDueFilePartRenewals,
  listFilePartCacheEntries,
  markFilePartRenewFailed,
  markFilePartRenewing,
  markFilePartResolveFailed,
  overwriteFilePartCacheEntry,
  useFilePartCache,
} from '@/components/agents/file-part-cache';
import type * as Base64DataUrlModule from '@/lib/base64-data-url';
import { setSignOutActive } from '@/lib/auth/sign-out-state';

type FileInstance = {
  uri: string;
  exists?: boolean;
  written?: { content: string; encoding?: string };
  write: (content: string, options?: { encoding?: string }) => Promise<void>;
  delete?: () => void;
  filename: string;
};

const R2_HOST = `${['e115', 'e769', 'bcdd', '4c3d', '66af', '59d3', '332c', 'b394'].join(
  ''
)}.r2.cloudflarestorage.com`;
const R2_URL = `https://${R2_HOST}`;
const THIRD_PARTY_R2_URL = `https://${'0123'.repeat(8)}.r2.cloudflarestorage.com`;

const fileInstances: FileInstance[] = [];

function expectedCacheUri(partId: string, filename: string, token = 1): string {
  return `file:///cache/session-file-parts/${partId}-w${token}-${filename}`;
}

/** String-like base64 `data:` URL whose decoded byte weight is `decodedBytes`
 *  without allocating its body. */
function stringLikeBase64DataUrl(prefix: string, decodedBytes: number): string {
  const bodyLength = Math.ceil((decodedBytes * 4) / 3);
  const body = {
    length: bodyLength,
    endsWith() {
      return false;
    },
  } as unknown as string;
  const fake = {
    length: prefix.length + bodyLength,
    startsWith(search: string) {
      return prefix.startsWith(search);
    },
    endsWith() {
      return false;
    },
    slice(start: number, end?: number) {
      if (start === 0 && end !== undefined) {
        return prefix.slice(start, end);
      }
      return body;
    },
    toString() {
      return prefix;
    },
  };
  return fake as unknown as string;
}

/** String-like `data:` URL with a declared length without allocating its body. */
function stringLikeDataUrl(prefix: string, length: number): string {
  const fake = {
    length,
    startsWith(search: string) {
      return prefix.startsWith(search);
    },
    endsWith() {
      return false;
    },
    slice(start: number, end?: number) {
      if (start === 0 && end !== undefined) {
        return prefix.slice(start, end);
      }
      return 'QUJD';
    },
    toString() {
      return prefix;
    },
  };
  return fake as unknown as string;
}

const expoFileSystemMock = vi.hoisted(() => {
  const deletedUris: string[] = [];
  const directoryEntries = new Set<string>();
  let directoryExists = false;
  const markFileWritten = (uri: string) => {
    directoryEntries.add(uri);
  };
  const markFileDeleted = (uri: string) => {
    deletedUris.push(uri);
    directoryEntries.delete(uri);
  };
  const resetFileSystem = () => {
    directoryExists = false;
    directoryEntries.clear();
  };
  const directoryCreate = vi.fn(() => {
    directoryExists = true;
  });
  const directoryDelete = vi.fn(() => {
    directoryExists = false;
    directoryEntries.clear();
  });
  const Directory = vi.fn(function DirectoryMock(_base: unknown, name: string) {
    return {
      name,
      create: directoryCreate,
      get exists() {
        return directoryExists;
      },
      list: () => [...directoryEntries],
      delete: directoryDelete,
    };
  });
  const File = vi.fn(function FileMock(directoryOrUri: { name?: string }, filename: string) {
    const rawDirectory: unknown = directoryOrUri;
    const baseUri =
      typeof rawDirectory === 'string' ? rawDirectory : 'file:///cache/session-file-parts';
    const uri = filename ? `${baseUri}/${filename}` : baseUri;
    const instance: FileInstance = {
      uri,
      write(content, options) {
        this.written = { content, encoding: options?.encoding };
        markFileWritten(uri);
        return Promise.resolve();
      },
      delete() {
        markFileDeleted(instance.uri);
      },
      filename,
    };
    fileInstances.push(instance);
    return instance;
  });
  return {
    Directory,
    File,
    Paths: { cache: 'file:///cache' },
    directoryCreate,
    directoryDelete,
    deletedUris,
    markFileWritten,
    markFileDeleted,
    resetFileSystem,
  };
});

vi.mock('expo-file-system', () => ({
  Directory: expoFileSystemMock.Directory,
  File: expoFileSystemMock.File,
  Paths: expoFileSystemMock.Paths,
}));

vi.mock('@/lib/share-remote-file', () => ({
  getSafeCacheFilename: ({ id, filename }: { id: string; filename: string }) =>
    `${id}-${filename.replaceAll(/[^a-zA-Z0-9._-]/g, '_')}`,
}));

const base64DataUrlMock = vi.hoisted(() => ({ stripCalls: 0 }));

vi.mock('@/lib/base64-data-url', async importOriginal => {
  const actual = await importOriginal<typeof Base64DataUrlModule>();
  return {
    ...actual,
    stripDataUrlBase64Prefix: (...args: Parameters<typeof actual.stripDataUrlBase64Prefix>) => {
      base64DataUrlMock.stripCalls += 1;
      return actual.stripDataUrlBase64Prefix(...args);
    },
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  base64DataUrlMock.stripCalls = 0;
  fileInstances.length = 0;
  expoFileSystemMock.deletedUris.length = 0;
  expoFileSystemMock.resetFileSystem();
  setSignOutActive(false);
  __resetFilePartCacheForTests();
});

afterEach(() => {
  setSignOutActive(false);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Settle the fire-and-forget `data:` write continuations, for "nothing further
 *  landed" checks. A macrotask runs only after every microtask of the write chain
 *  has drained, so the wait cannot fall short of the chain the way a fixed tick
 *  count can. The pending-entry case below is the no-reset control: it publishes
 *  through this same drain, which is what makes the sign-out absence check mean
 *  "the publish ran and was refused" rather than "the publish had not run yet". */
async function drainCacheWrites(): Promise<void> {
  // A zero-delay macrotask is a scheduling barrier, not a timing guess.
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setTimeout(resolve, 0);
  await promise;
}

describe('cacheFilePart', () => {
  it('records url, mime, and filename for a part id', () => {
    cacheFilePart('part-1', {
      url: `${R2_URL}/report.pdf`,
      mime: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(getFilePartCacheEntry('part-1')).toEqual({
      url: `${R2_URL}/report.pdf`,
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
  });

  it('omits filename when the payload has none', () => {
    cacheFilePart('part-img', {
      url: `${R2_URL}/a.png`,
      mime: 'image/png',
    });

    expect(getFilePartCacheEntry('part-img')).toEqual({
      url: `${R2_URL}/a.png`,
      mime: 'image/png',
    });
  });

  it('first write wins for a duplicate part id', () => {
    cacheFilePart('part-dup', {
      url: `${R2_URL}/a.png`,
      mime: 'image/png',
    });
    cacheFilePart('part-dup', {
      url: `${R2_URL}/b.png`,
      mime: 'image/png',
    });

    expect(getFilePartCacheEntry('part-dup')).toEqual({
      url: `${R2_URL}/a.png`,
      mime: 'image/png',
    });
  });

  it('writes a data: URL to disk and stores the file:// URI', async () => {
    cacheFilePart('part-1', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });

    const file = fileInstances[0];
    expect(file?.filename).toBe('part-1-w1-report.pdf');
    await vi.waitFor(() => {
      expect(getFilePartCacheEntry('part-1')?.url).toBe(expectedCacheUri('part-1', 'report.pdf'));
    });
    expect(file?.written).toEqual({ content: 'QUJD', encoding: 'base64' });
  });

  it('strips each base64 data: payload exactly once and writes that payload', async () => {
    const payloads = ['QUJD', 'QUJ=', 'QQ=='];
    for (const [index, base64] of payloads.entries()) {
      const partId = `part-strip-once-${index}`;
      cacheFilePart(partId, {
        url: `data:application/pdf;base64,${base64}`,
        mime: 'application/pdf',
        filename: `${partId}.pdf`,
      });

      expect(base64DataUrlMock.stripCalls).toBe(index + 1);
      expect(fileInstances[index]?.written).toEqual({ content: base64, encoding: 'base64' });
    }

    await vi.waitFor(() => {
      expect(getFilePartCacheEntry('part-strip-once-2')?.url).toBe(
        expectedCacheUri('part-strip-once-2', 'part-strip-once-2.pdf', 3)
      );
    });
    expect(base64DataUrlMock.stripCalls).toBe(payloads.length);
  });

  it('stores an http(s) URL as-is without writing to disk', () => {
    cacheFilePart('part-1', {
      url: `${R2_URL}/report.pdf`,
      mime: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(fileInstances).toHaveLength(0);
    expect(getFilePartCacheEntry('part-1')?.url).toBe(`${R2_URL}/report.pdf`);
  });

  it('stores the raw URL when the data: prefix cannot be stripped', async () => {
    cacheFilePart('part-1', {
      url: 'data:text/plain,hello',
      mime: 'text/plain',
      filename: 'note.txt',
    });

    expect(fileInstances).toHaveLength(0);
    await vi.waitFor(() => {
      expect(getFilePartCacheEntry('part-1')?.url).toBe('data:text/plain,hello');
    });
  });

  it('stores the raw URL when the disk write fails', async () => {
    expoFileSystemMock.File.mockImplementationOnce(function FileFail(
      _directory: { name?: string },
      filename: string
    ) {
      const instance = {
        uri: `file:///cache/session-file-parts/${filename}`,
        write: vi.fn(() => Promise.reject(new Error('disk full'))),
        filename,
      };
      fileInstances.push(instance);
      return instance;
    });

    expect(() => {
      cacheFilePart('part-1', {
        url: 'data:application/pdf;base64,QUJD',
        mime: 'application/pdf',
        filename: 'report.pdf',
      });
    }).not.toThrow();

    await vi.waitFor(() => {
      expect(getFilePartCacheEntry('part-1')?.url).toBe('data:application/pdf;base64,QUJD');
    });
  });

  it('does not store a file:// URL', () => {
    cacheFilePart('part-1', {
      url: 'file:///etc/passwd',
      mime: 'text/plain',
      filename: 'passwd',
    });

    expect(fileInstances).toHaveLength(0);
    expect(getFilePartCacheEntry('part-1')).toBeUndefined();
  });

  it('does not store a non-http(s)/data: URL', () => {
    cacheFilePart('part-1', {
      url: 'ftp://example.com/report.pdf',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(fileInstances).toHaveLength(0);
    expect(getFilePartCacheEntry('part-1')).toBeUndefined();
  });

  it('stores a ref-only entry for a cloud-agent attachment file:// URL', () => {
    const uuid = '11111111-2222-4333-8444-555555555555';
    cacheFilePart('part-attach', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.md`,
      mime: 'text/markdown',
      filename: `${uuid}.md`,
    });

    expect(fileInstances).toHaveLength(0);
    expect(getFilePartCacheEntry('part-attach')).toEqual({
      mime: 'text/markdown',
      filename: `${uuid}.md`,
      attachmentRef: { messageUuid: uuid, filename: `${uuid}.md` },
    });
    expect(getFilePartCacheEntry('part-attach')).not.toHaveProperty('url');
  });
});

describe('overwriteFilePartCacheEntry', () => {
  const uuid = '11111111-2222-4333-8444-555555555555';

  it('replaces url, preserves attachmentRef, and emits', async () => {
    cacheFilePart('part-overwrite', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.md`,
      mime: 'text/markdown',
      filename: `${uuid}.md`,
    });
    const renderer = await mountProbe('part-overwrite');

    await act(async () => {
      await Promise.resolve();
      overwriteFilePartCacheEntry('part-overwrite', {
        url: `${R2_URL}/signed`,
        mime: 'text/markdown',
        filename: `${uuid}.md`,
      });
    });

    expect(textOf(renderer)).toBe(`${R2_URL}/signed|ok`);
    expect(getFilePartCacheEntry('part-overwrite')).toEqual({
      url: `${R2_URL}/signed`,
      mime: 'text/markdown',
      filename: `${uuid}.md`,
      attachmentRef: { messageUuid: uuid, filename: `${uuid}.md` },
    });
    renderer.unmount();
  });

  it('publishes a distinct file when overwriting a data: entry with the same filename', async () => {
    cacheFilePart('part-data-same-name', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const firstUri = expectedCacheUri('part-data-same-name', 'report.pdf');
    await vi.waitFor(() => {
      expect(getFilePartCacheEntry('part-data-same-name')?.url).toBe(firstUri);
    });

    overwriteFilePartCacheEntry('part-data-same-name', {
      url: 'data:application/pdf;base64,REVG',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const secondUri = expectedCacheUri('part-data-same-name', 'report.pdf', 2);
    await drainCacheWrites();

    expect(fileInstances).toHaveLength(2);
    expect(fileInstances[1]?.written).toEqual({ content: 'REVG', encoding: 'base64' });
    expect(secondUri).not.toBe(firstUri);
    expect(expoFileSystemMock.deletedUris).toContain(firstUri);
    expect(getFilePartCacheEntry('part-data-same-name')?.url).toBe(secondUri);
  });

  it('strips a base64 data: payload once when overwriting', async () => {
    const base64 = 'REVG';
    overwriteFilePartCacheEntry('part-overwrite-single-strip', {
      url: `data:application/pdf;base64,${base64}`,
      mime: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(base64DataUrlMock.stripCalls).toBe(1);
    expect(fileInstances[0]?.written).toEqual({ content: base64, encoding: 'base64' });
    await vi.waitFor(() => {
      expect(getFilePartCacheEntry('part-overwrite-single-strip')?.url).toBe(
        expectedCacheUri('part-overwrite-single-strip', 'report.pdf')
      );
    });
    expect(base64DataUrlMock.stripCalls).toBe(1);
  });

  it('keeps attachmentRef and clears resolveFailed after a failed resolve', () => {
    cacheFilePart('part-overwrite-failed', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.md`,
      mime: 'text/markdown',
      filename: `${uuid}.md`,
    });
    markFilePartResolveFailed('part-overwrite-failed');

    overwriteFilePartCacheEntry('part-overwrite-failed', {
      url: `${R2_URL}/fresh.md`,
      mime: 'text/markdown',
      filename: 'fresh.md',
    });

    expect(getFilePartCacheEntry('part-overwrite-failed')).toEqual({
      url: `${R2_URL}/fresh.md`,
      mime: 'text/markdown',
      filename: 'fresh.md',
      attachmentRef: { messageUuid: uuid, filename: `${uuid}.md` },
    });
    expect(getFilePartCacheEntry('part-overwrite-failed')).not.toHaveProperty('resolveFailed');
  });

  it('persists urlExpiresAt and keeps attachmentRef', () => {
    cacheFilePart('part-overwrite-expiry', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${uuid}.md`,
      mime: 'text/markdown',
      filename: `${uuid}.md`,
    });

    overwriteFilePartCacheEntry('part-overwrite-expiry', {
      url: `${R2_URL}/fresh.md`,
      mime: 'text/markdown',
      filename: `${uuid}.md`,
      urlExpiresAt: 1_800_000_000_000,
    });

    expect(getFilePartCacheEntry('part-overwrite-expiry')).toEqual({
      url: `${R2_URL}/fresh.md`,
      mime: 'text/markdown',
      filename: `${uuid}.md`,
      urlExpiresAt: 1_800_000_000_000,
      attachmentRef: { messageUuid: uuid, filename: `${uuid}.md` },
    });
  });

  it('does not overwrite or emit when the payload URL is unusable', async () => {
    cacheFilePart('part-overwrite-unusable', {
      url: `${R2_URL}/keep.md`,
      mime: 'text/markdown',
      filename: 'keep.md',
    });
    const before = getFilePartCacheEntry('part-overwrite-unusable');

    const onRender = vi.fn<() => void>();
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    await act(async () => {
      await Promise.resolve();
      ref.current = TestRenderer.create(
        createElement(CountingProbe, { partId: 'part-overwrite-unusable', onRender })
      );
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }
    const rendersBefore = onRender.mock.calls.length;
    expect(textOf(renderer)).toBe(`${R2_URL}/keep.md`);

    await act(async () => {
      await Promise.resolve();
      overwriteFilePartCacheEntry('part-overwrite-unusable', {
        url: 'file:///etc/passwd',
        mime: 'text/plain',
        filename: 'x.txt',
      });
    });

    expect(getFilePartCacheEntry('part-overwrite-unusable')).toBe(before);
    expect(textOf(renderer)).toBe(`${R2_URL}/keep.md`);
    expect(onRender.mock.calls.length).toBe(rendersBefore);

    renderer.unmount();
  });
});

describe('markFilePartResolveFailed / clearFilePartResolveFailed', () => {
  const uuid = '11111111-2222-4333-8444-555555555555';

  it('marks on a new identity, clears the key, and emits', async () => {
    cacheFilePart('part-fail', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/x.md`,
      mime: 'text/markdown',
      filename: 'x.md',
    });
    const before = getFilePartCacheEntry('part-fail');
    const renderer = await mountProbe('part-fail');

    await act(async () => {
      await Promise.resolve();
      markFilePartResolveFailed('part-fail');
    });
    const marked = getFilePartCacheEntry('part-fail');
    expect(marked?.resolveFailed).toBe(true);
    expect(marked).not.toBe(before);
    expect(textOf(renderer)).toBe('none|failed');

    await act(async () => {
      await Promise.resolve();
      clearFilePartResolveFailed('part-fail');
    });
    const cleared = getFilePartCacheEntry('part-fail');
    expect(cleared).not.toHaveProperty('resolveFailed');
    expect(cleared).not.toBe(marked);
    expect(textOf(renderer)).toBe('none|ok');

    renderer.unmount();
  });
});

describe('markFilePartRenewing / clearFilePartRenewing', () => {
  const uuid = '11111111-2222-4333-8444-555555555555';

  it('marks on a new identity and clears the key', async () => {
    cacheFilePart('part-renewing', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/x.md`,
      mime: 'text/markdown',
      filename: 'x.md',
    });
    const before = getFilePartCacheEntry('part-renewing');
    const renderer = await mountProbe('part-renewing');

    await act(async () => {
      await Promise.resolve();
      markFilePartRenewing('part-renewing');
    });
    const marked = getFilePartCacheEntry('part-renewing');
    expect(marked?.renewing).toBe(true);
    expect(marked).not.toBe(before);

    await act(async () => {
      await Promise.resolve();
      clearFilePartRenewing('part-renewing');
    });
    const cleared = getFilePartCacheEntry('part-renewing');
    expect(cleared).not.toHaveProperty('renewing');
    expect(cleared).not.toBe(marked);

    renderer.unmount();
  });
});

describe('markFilePartResolveFailed clears renewing', () => {
  const uuid = '11111111-2222-4333-8444-555555555555';

  it('drops a stale renewing flag when a presign fails', () => {
    cacheFilePart('part-fail-renewing', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/x.md`,
      mime: 'text/markdown',
      filename: 'x.md',
    });
    markFilePartRenewing('part-fail-renewing');
    expect(getFilePartCacheEntry('part-fail-renewing')?.renewing).toBe(true);

    markFilePartResolveFailed('part-fail-renewing');

    const failed = getFilePartCacheEntry('part-fail-renewing');
    expect(failed?.resolveFailed).toBe(true);
    expect(failed).not.toHaveProperty('renewing');
  });
});

describe('listFilePartCacheEntries', () => {
  it('returns every part id in the map', () => {
    cacheFilePart('part-a', {
      url: `${R2_URL}/a.png`,
      mime: 'image/png',
    });
    cacheFilePart('part-b', {
      url: `${R2_URL}/b.png`,
      mime: 'image/png',
    });

    const ids = listFilePartCacheEntries()
      .map(({ partId }) => partId)
      .toSorted();
    expect(ids).toEqual(['part-a', 'part-b']);
  });
});

describe('renewable deadline index', () => {
  const uuid = '00000000-0000-4000-8000-000000000001';

  function cacheRenewable(partId: string, filename: string, expiresAt?: number): void {
    cacheFilePart(partId, {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${filename}`,
      mime: 'image/png',
      filename,
    });
    overwriteFilePartCacheEntry(partId, {
      url: `${R2_URL}/${filename}`,
      mime: 'image/png',
      filename,
      ...(expiresAt !== undefined ? { urlExpiresAt: expiresAt } : {}),
    });
  }

  it('tracks the earliest renewable deadline incrementally across overwrites', async () => {
    const renderers: TestRenderer.ReactTestRenderer[] = [];
    cacheRenewable('part-a', 'a.png', 2_000);
    renderers.push(await mountProbe('part-a'));
    cacheRenewable('part-b', 'b.png', 1_000);
    renderers.push(await mountProbe('part-b'));
    expect(getEarliestRenewableExpiresAt()).toBe(1_000);

    // Moving the earliest entry later exposes the next deadline.
    overwriteFilePartCacheEntry('part-b', {
      url: `${R2_URL}/b-fresh.png`,
      mime: 'image/png',
      filename: 'b.png',
      urlExpiresAt: 3_000,
    });
    expect(getEarliestRenewableExpiresAt()).toBe(2_000);

    // Missing or non-finite expiries are indexed as immediately due.
    cacheRenewable('part-c', 'c.png', Number.NaN);
    renderers.push(await mountProbe('part-c'));
    expect(getEarliestRenewableExpiresAt()).toBe(Number.NEGATIVE_INFINITY);

    overwriteFilePartCacheEntry('part-c', {
      url: `${R2_URL}/c-fresh.png`,
      mime: 'image/png',
      filename: 'c.png',
      urlExpiresAt: 4_000,
    });
    expect(getEarliestRenewableExpiresAt()).toBe(2_000);

    cacheRenewable('part-d', 'd.png');
    renderers.push(await mountProbe('part-d'));
    expect(getEarliestRenewableExpiresAt()).toBe(Number.NEGATIVE_INFINITY);

    clearFilePartCache();
    expect(getEarliestRenewableExpiresAt()).toBeUndefined();
    for (const renderer of renderers) {
      renderer.unmount();
    }
  });

  it('indexes renewable deadlines only while the entry has an active subscriber', async () => {
    cacheRenewable('part-a', 'a.png', 2_000);
    expect(getEarliestRenewableExpiresAt()).toBeUndefined();

    const first = await mountProbe('part-a');
    expect(getEarliestRenewableExpiresAt()).toBe(2_000);

    // Multiple subscribers are ref-counted: unmounting one keeps the deadline.
    const second = await mountProbe('part-a');
    first.unmount();
    expect(getEarliestRenewableExpiresAt()).toBe(2_000);

    second.unmount();
    expect(getEarliestRenewableExpiresAt()).toBeUndefined();

    // An overwrite while off-screen must not re-index the entry.
    overwriteFilePartCacheEntry('part-a', {
      url: `${R2_URL}/a-fresh.png`,
      mime: 'image/png',
      filename: 'a.png',
      urlExpiresAt: 3_000,
    });
    expect(getEarliestRenewableExpiresAt()).toBeUndefined();

    const third = await mountProbe('part-a');
    expect(getEarliestRenewableExpiresAt()).toBe(3_000);
    third.unmount();
    expect(getEarliestRenewableExpiresAt()).toBeUndefined();
  });

  it('lists only due renewable entries at or before the cutoff', async () => {
    const renderers: TestRenderer.ReactTestRenderer[] = [];
    cacheRenewable('part-a', 'a.png', 1_000);
    renderers.push(await mountProbe('part-a'));
    cacheRenewable('part-b', 'b.png', 2_000);
    renderers.push(await mountProbe('part-b'));
    cacheRenewable('part-c', 'c.png', 3_000);
    renderers.push(await mountProbe('part-c'));
    cacheRenewable('part-d', 'd.png', Number.NaN);
    renderers.push(await mountProbe('part-d'));
    // A URL-only entry without an attachment ref is never renewable.
    cacheFilePart('part-url-only', { url: `${R2_URL}/only.png`, mime: 'image/png' });
    renderers.push(await mountProbe('part-url-only'));

    const due = listDueFilePartCacheEntries(2_000);
    expect(due.map(({ partId }) => partId).toSorted()).toEqual(['part-a', 'part-b', 'part-d']);
    for (const renderer of renderers) {
      renderer.unmount();
    }
  });

  it('evaluates renewal eligibility and delay with backoff and non-finite expiries', () => {
    const ref = { messageUuid: uuid, filename: 'a.png' };
    const base: FilePartCacheEntry = {
      url: `${R2_URL}/a.png`,
      mime: 'image/png',
      attachmentRef: ref,
    };

    expect(isFilePartRenewDue({ ...base, urlExpiresAt: 200_000 }, 100_000)).toBe(true);
    expect(isFilePartRenewDue({ ...base, urlExpiresAt: 220_000 }, 100_000)).toBe(true);
    expect(isFilePartRenewDue({ ...base, urlExpiresAt: 250_000 }, 100_000)).toBe(false);
    expect(isFilePartRenewDue({ ...base, urlExpiresAt: Number.NaN }, 100_000)).toBe(true);
    expect(isFilePartRenewDue(base, 100_000)).toBe(true);
    expect(isFilePartRenewDue({ url: `${R2_URL}/a.png`, mime: 'image/png' }, 100_000)).toBe(false);
    expect(
      isFilePartRenewDue({ ...base, urlExpiresAt: 220_000, renewRetryAt: 150_000 }, 100_000)
    ).toBe(false);
    expect(
      isFilePartRenewDue({ ...base, urlExpiresAt: 220_000, renewRetryAt: 150_000 }, 150_000)
    ).toBe(true);
    expect(
      isFilePartRenewDue({ ...base, urlExpiresAt: 220_000, renewRetryAt: Number.NaN }, 100_000)
    ).toBe(true);
    expect(
      isFilePartRenewDue({ ...base, urlExpiresAt: Number.NaN, renewRetryAt: 150_000 }, 100_000)
    ).toBe(false);
    expect(
      isFilePartRenewDue({ ...base, urlExpiresAt: Number.NaN, renewRetryAt: 150_000 }, 150_000)
    ).toBe(true);

    expect(getFilePartRenewDueInMs(200_000, 100_000)).toBe(0);
    expect(getFilePartRenewDueInMs(220_000, 100_000)).toBe(0);
    expect(getFilePartRenewDueInMs(250_000, 100_000)).toBe(30_000);
    expect(getFilePartRenewDueInMs(Number.NEGATIVE_INFINITY, 100_000)).toBe(0);
  });

  it('indexes retry backoff without replacing the actual expiry or hiding siblings', async () => {
    const renderers: TestRenderer.ReactTestRenderer[] = [];
    cacheRenewable('part-a', 'a.png', 1_000);
    renderers.push(await mountProbe('part-a'));
    cacheRenewable('part-b', 'b.png', 2_500);
    renderers.push(await mountProbe('part-b'));

    markFilePartRenewFailed('part-a', 1, 5_000);

    const failed = getFilePartCacheEntry('part-a');
    expect(failed?.urlExpiresAt).toBe(1_000);
    expect(failed?.renewRetryAt).toBe(5_000);
    expect(failed?.renewFailureCount).toBe(1);
    expect(failed).not.toHaveProperty('renewing');
    expect(getEarliestRenewableExpiresAt()).toBe(2_500);
    expect(listDueFilePartCacheEntries(3_000).map(({ partId }) => partId)).toEqual(['part-b']);
    expect(listDueFilePartRenewals(3_000).map(({ partId }) => partId)).toEqual(['part-b']);
    expect(
      listDueFilePartCacheEntries(5_000 + 120_000)
        .map(({ partId }) => partId)
        .toSorted()
    ).toEqual(['part-a', 'part-b']);
    expect(
      listDueFilePartRenewals(5_000)
        .map(({ partId }) => partId)
        .toSorted()
    ).toEqual(['part-a', 'part-b']);

    overwriteFilePartCacheEntry('part-a', {
      url: `${R2_URL}/a-fresh.png`,
      mime: 'image/png',
      filename: 'a.png',
      urlExpiresAt: 9_000,
    });
    const renewed = getFilePartCacheEntry('part-a');
    expect(renewed).not.toHaveProperty('renewRetryAt');
    expect(renewed).not.toHaveProperty('renewFailureCount');
    expect(getEarliestRenewableExpiresAt()).toBe(2_500);
    for (const renderer of renderers) {
      renderer.unmount();
    }
  });

  it('drops retry metadata when the cache entry expires', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    cacheRenewable('part-retry-ttl', 'retry.png', 5_000_000);
    const renderer = await mountProbe('part-retry-ttl');
    markFilePartRenewFailed('part-retry-ttl', 2, 1_100_000);
    expect(getFilePartCacheEntry('part-retry-ttl')?.renewRetryAt).toBe(1_100_000);
    renderer.unmount();

    now.mockReturnValue(1_000_000 + 30 * 60 * 1000 + 1);
    expect(getFilePartCacheEntry('part-retry-ttl')).toBeUndefined();

    cacheRenewable('part-retry-ttl', 'retry.png', 5_000_000);
    const fresh = getFilePartCacheEntry('part-retry-ttl');
    expect(fresh).not.toHaveProperty('renewRetryAt');
    expect(fresh).not.toHaveProperty('renewFailureCount');
  });
});
describe('isUsableFilePartUrl', () => {
  const r2Host = R2_HOST;

  it('accepts data: URLs and R2 storage https URLs', () => {
    expect(isUsableFilePartUrl('data:image/png;base64,AAA')).toBe(true);
    expect(isUsableFilePartUrl(`https://${r2Host}/a.png`)).toBe(true);
    expect(isUsableFilePartUrl(`https://${r2Host}:443/a.png`)).toBe(true);
  });

  it('rejects cleartext, third-party, local-network, and malformed URLs', () => {
    expect(isUsableFilePartUrl(`http://${r2Host}/a.png`)).toBe(false);
    expect(isUsableFilePartUrl('https://example.com/a.png')).toBe(false);
    expect(isUsableFilePartUrl('http://example.com/a.png')).toBe(false);
    expect(isUsableFilePartUrl('http://127.0.0.1/a.png')).toBe(false);
    expect(isUsableFilePartUrl('http://192.168.1.10/a.png')).toBe(false);
    expect(isUsableFilePartUrl('http://169.254.169.254/latest/meta-data/')).toBe(false);
    expect(isUsableFilePartUrl(`https://user:pw@${r2Host}/a.png`)).toBe(false);
    expect(isUsableFilePartUrl(`https://${r2Host}:8443/a.png`)).toBe(false);
    expect(isUsableFilePartUrl(`https://${r2Host}.outside.example/a.png`)).toBe(false);
    expect(isUsableFilePartUrl('https://0123.r2.cloudflarestorage.com/a.png')).toBe(false);
    expect(isUsableFilePartUrl(`${THIRD_PARTY_R2_URL}/a.png`)).toBe(false);
    expect(isUsableFilePartUrl('file:///cache/a.png')).toBe(false);
    expect(isUsableFilePartUrl('ftp://example.com/a.png')).toBe(false);
    expect(isUsableFilePartUrl('')).toBe(false);
  });
});

describe('untrusted FilePart URL rejection', () => {
  const r2Host = R2_HOST;

  it.each<[string, string]>([
    ['a cleartext URL', 'http://127.0.0.1/a.png'],
    ['a LAN URL', 'http://192.168.1.10/a.png'],
    ['a third-party https URL', 'https://outside.example/a.png'],
    ['a third-party R2 URL', `${THIRD_PARTY_R2_URL}/a.png`],
    ['a userinfo URL', `https://user:pw@${r2Host}/a.png`],
    ['a non-default port URL', `https://${r2Host}:8443/a.png`],
  ])('does not cache %s', (_label, url) => {
    cacheFilePart('part-untrusted', { url, mime: 'image/png', filename: 'a.png' });

    expect(getFilePartCacheEntry('part-untrusted')).toBeUndefined();
    expect(fileInstances).toHaveLength(0);
  });

  it('does not overwrite an entry with an untrusted URL', () => {
    const validUrl = `https://${r2Host}/a.png`;
    cacheFilePart('part-overwrite-untrusted', { url: validUrl, mime: 'image/png' });
    const before = getFilePartCacheEntry('part-overwrite-untrusted');

    overwriteFilePartCacheEntry('part-overwrite-untrusted', {
      url: 'https://outside.example/b.png',
      mime: 'image/png',
    });

    expect(getFilePartCacheEntry('part-overwrite-untrusted')).toBe(before);
  });
});

function Probe({ partId }: { partId: string }) {
  const entry = useFilePartCache(partId);
  return createElement('Text', null, entry?.url ?? 'none');
}

function EntryProbe({ partId }: { partId: string }) {
  const entry = useFilePartCache(partId);
  const failed = entry?.resolveFailed === true ? 'failed' : 'ok';
  return createElement('Text', null, `${entry?.url ?? 'none'}|${failed}`);
}

function CountingProbe({ partId, onRender }: { partId: string; onRender: () => void }) {
  const entry = useFilePartCache(partId);
  onRender();
  return createElement('Text', null, entry?.url ?? 'none');
}

async function mountProbe(partId: string): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(createElement(EntryProbe, { partId }));
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

function textOf(renderer: TestRenderer.ReactTestRenderer): string | undefined {
  const node = renderer.root.find(n => typeof n.type === 'string' && (n.type as string) === 'Text');
  return node.props.children as string | undefined;
}

describe('useFilePartCache', () => {
  it('re-renders a subscriber when a new part is cached', async () => {
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    await act(async () => {
      await Promise.resolve();
      ref.current = TestRenderer.create(createElement(Probe, { partId: 'p1' }));
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }

    expect(textOf(renderer)).toBe('none');

    await act(async () => {
      await Promise.resolve();
      cacheFilePart('p1', {
        url: `${R2_URL}/a.png`,
        mime: 'image/png',
      });
    });

    expect(textOf(renderer)).toBe(`${R2_URL}/a.png`);

    renderer.unmount();
  });

  it('wakes only the subscribers of the part that changed', async () => {
    const rendersA = vi.fn<() => void>();
    const rendersB = vi.fn<() => void>();
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    await act(async () => {
      await Promise.resolve();
      ref.current = TestRenderer.create(
        createElement(
          'View',
          null,
          createElement(CountingProbe, { partId: 'part-a', onRender: rendersA }),
          createElement(CountingProbe, { partId: 'part-b', onRender: rendersB })
        )
      );
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }
    expect(rendersA).toHaveBeenCalledTimes(1);
    expect(rendersB).toHaveBeenCalledTimes(1);

    await act(async () => {
      await Promise.resolve();
      cacheFilePart('part-a', {
        url: `${R2_URL}/a.png`,
        mime: 'image/png',
      });
    });

    expect(rendersA).toHaveBeenCalledTimes(2);
    expect(rendersB).toHaveBeenCalledTimes(1);
    expect(getFilePartCacheEntry('part-b')).toBeUndefined();

    renderer.unmount();
  });

  it('keeps mounted subscribers registered across a cache reset', async () => {
    const renderer = await mountProbe('part-reset');
    expect(hasActiveFilePartSubscribers('part-reset')).toBe(true);
    expect(hasAnyActiveFilePartSubscribers()).toBe(true);

    __resetFilePartCacheForTests();

    expect(hasActiveFilePartSubscribers('part-reset')).toBe(true);
    expect(hasAnyActiveFilePartSubscribers()).toBe(true);

    renderer.unmount();
    expect(hasActiveFilePartSubscribers('part-reset')).toBe(false);
    expect(hasAnyActiveFilePartSubscribers()).toBe(false);
  });
});

describe('clearFilePartCache', () => {
  it('deletes the cache directory and resets in-memory entries', async () => {
    cacheFilePart('part-clear', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    await vi.waitFor(() => {
      expect(getFilePartCacheEntry('part-clear')?.url).toBe(
        expectedCacheUri('part-clear', 'report.pdf')
      );
    });

    clearFilePartCache();

    expect(expoFileSystemMock.directoryDelete).toHaveBeenCalledTimes(1);
    expect(getFilePartCacheEntry('part-clear')).toBeUndefined();
  });

  it('skips delete when the directory does not exist', () => {
    expoFileSystemMock.Directory.mockImplementationOnce(function DirectoryMissing(
      _base: unknown,
      name: string
    ) {
      return {
        name,
        create: expoFileSystemMock.directoryCreate,
        exists: false,
        list: () => [],
        delete: expoFileSystemMock.directoryDelete,
      };
    });

    expect(() => {
      clearFilePartCache();
    }).not.toThrow();
    expect(expoFileSystemMock.directoryDelete).not.toHaveBeenCalled();
  });
});

describe('cacheFilePart write lifetime', () => {
  it('publishes a pending entry at once and the file URI only after the write resolves', async () => {
    const write = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(function FilePending(
      _directory: { name?: string },
      filename: string
    ) {
      const instance = {
        uri: `file:///cache/session-file-parts/${filename}`,
        write: vi.fn(() => write.promise),
        filename,
      };
      fileInstances.push(instance);
      return instance;
    });

    cacheFilePart('part-slow', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });

    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-slow')).toEqual({
      mime: 'application/pdf',
      filename: 'report.pdf',
      writePending: true,
    });

    write.resolve(undefined);
    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-slow')?.url).toBe(
      expectedCacheUri('part-slow', 'report.pdf')
    );
    expect(getFilePartCacheEntry('part-slow')).not.toHaveProperty('writePending');
  });

  it('does not publish a write that resolves after a sign-out reset', async () => {
    const write = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(function FilePending(
      _directory: { name?: string },
      filename: string
    ) {
      const instance = {
        uri: `file:///cache/session-file-parts/${filename}`,
        write: vi.fn(() => write.promise),
        filename,
      };
      fileInstances.push(instance);
      return instance;
    });

    cacheFilePart('part-late', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    clearFilePartCache();
    write.resolve(undefined);
    await drainCacheWrites();

    expect(getFilePartCacheEntry('part-late')).toBeUndefined();
  });

  it('keeps the next generation file when a pre-reset write resolves', async () => {
    const oldWrite = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(function FileOld(
      _directory: { name?: string },
      filename: string
    ) {
      const instance = {
        uri: `file:///cache/session-file-parts/${filename}`,
        write: vi.fn(() => oldWrite.promise),
        delete: () => {
          expoFileSystemMock.deletedUris.push(instance.uri);
        },
        filename,
      };
      fileInstances.push(instance);
      return instance;
    });

    cacheFilePart('part-generation', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const oldFile = fileInstances[0];
    const oldUri = oldFile?.uri;
    clearFilePartCache();

    cacheFilePart('part-generation', {
      url: 'data:application/pdf;base64,REVG',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const newFile = fileInstances[1];
    const newUri = newFile?.uri;
    await vi.waitFor(() => {
      expect(getFilePartCacheEntry('part-generation')?.url).toBe(newUri);
    });
    expect(oldFile?.filename).toBe('part-generation-w1-report.pdf');
    expect(newFile?.filename).toBe('part-generation-w2-g1-report.pdf');

    oldWrite.resolve(undefined);
    await drainCacheWrites();

    expect(getFilePartCacheEntry('part-generation')?.url).toBe(newUri);
    expect(expoFileSystemMock.deletedUris).toContain(oldUri);
    expect(expoFileSystemMock.deletedUris).not.toContain(newUri);
    expect(expoFileSystemMock.directoryDelete).toHaveBeenCalledTimes(1);
  });

  it('deletes an old-generation file after clear without recreating the removed cache directory', async () => {
    const oldWrite = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(function FileOld(
      _directory: { name?: string },
      filename: string
    ) {
      const instance = {
        uri: `file:///cache/session-file-parts/${filename}`,
        write: vi.fn(() => {
          expoFileSystemMock.markFileWritten(instance.uri);
          return oldWrite.promise;
        }),
        delete: () => {
          expoFileSystemMock.markFileDeleted(instance.uri);
        },
        filename,
      };
      fileInstances.push(instance);
      return instance;
    });

    cacheFilePart('part-cleanup', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const oldUri = fileInstances[0]?.uri;
    clearFilePartCache();
    expect(expoFileSystemMock.directoryDelete).toHaveBeenCalledTimes(1);

    oldWrite.resolve(undefined);
    await drainCacheWrites();

    expect(expoFileSystemMock.deletedUris).toContain(oldUri);
    expect(expoFileSystemMock.directoryDelete).toHaveBeenCalledTimes(1);
    expect(getFilePartCacheEntry('part-cleanup')).toBeUndefined();
  });

  it('removes a recreated cache directory when a stale current-generation write settles after an old-generation cleanup was deferred', async () => {
    const oldWrite = Promise.withResolvers<undefined>();
    const newWrite = Promise.withResolvers<undefined>();
    const pendingFile = (pending: Promise<undefined>) =>
      function PendingFile(_directory: { name?: string }, filename: string) {
        const instance = {
          uri: `file:///cache/session-file-parts/${filename}`,
          write: vi.fn(() => {
            expoFileSystemMock.markFileWritten(instance.uri);
            return pending;
          }),
          delete: () => {
            expoFileSystemMock.markFileDeleted(instance.uri);
          },
          filename,
        };
        fileInstances.push(instance);
        return instance;
      };
    expoFileSystemMock.File.mockImplementationOnce(pendingFile(oldWrite.promise));
    expoFileSystemMock.File.mockImplementationOnce(pendingFile(newWrite.promise));

    cacheFilePart('part-deferred', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const oldUri = fileInstances[0]?.uri;
    clearFilePartCache();
    cacheFilePart('part-deferred', {
      url: 'data:application/pdf;base64,REVG',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const newUri = fileInstances[1]?.uri;

    oldWrite.resolve(undefined);
    await drainCacheWrites();
    expect(expoFileSystemMock.deletedUris).toContain(oldUri);
    expect(expoFileSystemMock.directoryDelete).toHaveBeenCalledTimes(1);

    setSignOutActive(true);
    newWrite.resolve(undefined);
    await drainCacheWrites();

    expect(expoFileSystemMock.deletedUris).toContain(newUri);
    expect(expoFileSystemMock.directoryDelete).toHaveBeenCalledTimes(2);
    expect(getFilePartCacheEntry('part-deferred')).toEqual({
      url: 'data:application/pdf;base64,REVG',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
  });

  it('settles a pending entry with the raw data URL when a write goes stale without a cache clear', async () => {
    const write = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(function FilePending(
      _directory: { name?: string },
      filename: string
    ) {
      const instance = {
        uri: `file:///cache/session-file-parts/${filename}`,
        write: vi.fn(() => {
          expoFileSystemMock.markFileWritten(instance.uri);
          return write.promise;
        }),
        delete: () => {
          expoFileSystemMock.markFileDeleted(instance.uri);
        },
        filename,
      };
      fileInstances.push(instance);
      return instance;
    });

    cacheFilePart('part-stale-fallback', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-stale-fallback')).toHaveProperty('writePending', true);

    // A sign-out that aborts before clearFilePartCache must still settle the
    // pending record instead of leaving it pinned until the session ends.
    setSignOutActive(true);
    write.resolve(undefined);
    await drainCacheWrites();
    setSignOutActive(false);

    expect(getFilePartCacheEntry('part-stale-fallback')).toEqual({
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
  });
});

describe('cache eviction bounds', () => {
  const uuid = '00000000-0000-4000-8000-000000000001';
  /** 4 MiB of base64 decodes to exactly 3 MiB. */
  const LARGE_DATA_URL = `data:application/pdf;base64,${'A'.repeat(4 * 1024 * 1024)}`;

  function cacheHttp(partId: string): void {
    cacheFilePart(partId, {
      url: `${R2_URL}/${partId}.png`,
      mime: 'image/png',
    });
  }

  function cacheRenewable(partId: string, expiresAt: number): void {
    cacheFilePart(partId, {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/${partId}.png`,
      mime: 'image/png',
      filename: `${partId}.png`,
    });
    overwriteFilePartCacheEntry(partId, {
      url: `${R2_URL}/${partId}.png`,
      mime: 'image/png',
      filename: `${partId}.png`,
      urlExpiresAt: expiresAt,
    });
  }

  it('caps settled entries at 300 by evicting the least recently used', () => {
    for (let index = 0; index <= 300; index += 1) {
      cacheHttp(`part-${index}`);
    }

    expect(getFilePartCacheEntry('part-0')).toBeUndefined();
    expect(getFilePartCacheEntry('part-1')).toBeDefined();
    expect(getFilePartCacheEntry('part-300')).toBeDefined();
    expect(listFilePartCacheEntries()).toHaveLength(300);
  });

  it('refreshes recency on lookup so a read entry survives a later write', () => {
    for (let index = 0; index < 300; index += 1) {
      cacheHttp(`part-${index}`);
    }
    expect(getFilePartCacheEntry('part-0')).toBeDefined();

    cacheHttp('part-new');

    expect(getFilePartCacheEntry('part-0')).toBeDefined();
    expect(getFilePartCacheEntry('part-1')).toBeUndefined();
    expect(listFilePartCacheEntries()).toHaveLength(300);
  });

  it('refreshes recency when a component subscribes via useFilePartCache', async () => {
    for (let index = 0; index < 300; index += 1) {
      cacheHttp(`part-${index}`);
    }
    const renderer = await mountProbe('part-0');

    cacheHttp('part-new');

    expect(getFilePartCacheEntry('part-0')).toBeDefined();
    expect(getFilePartCacheEntry('part-1')).toBeUndefined();
    expect(textOf(renderer)).toBe(`${R2_URL}/part-0.png|ok`);
    renderer.unmount();
  });

  it('evicts entries idle for the 30 minute TTL and removes renewal deadlines', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    cacheRenewable('part-renewable', 5_000_000);
    cacheHttp('part-idle');
    const renderer = await mountProbe('part-renewable');
    expect(getEarliestRenewableExpiresAt()).toBe(5_000_000);
    renderer.unmount();
    expect(getEarliestRenewableExpiresAt()).toBeUndefined();

    now.mockReturnValue(1_000_000 + 30 * 60 * 1000 + 1);
    expect(getEarliestRenewableExpiresAt()).toBeUndefined();
    expect(getFilePartCacheEntry('part-idle')).toBeUndefined();
    expect(listDueFilePartCacheEntries(6_000_000)).toEqual([]);
    expect(listFilePartCacheEntries()).toEqual([]);
  });

  it('keeps a mounted entry hot past the TTL and evicts it after unmount', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    cacheHttp('part-expiring');
    const renderer = await mountProbe('part-expiring');

    now.mockReturnValue(1_000_000 + 30 * 60 * 1000 + 1);
    await act(async () => {
      await Promise.resolve();
      expect(getFilePartCacheEntry('part-expiring')).toBeDefined();
    });
    expect(textOf(renderer)).toBe(`${R2_URL}/part-expiring.png|ok`);

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
    now.mockReturnValue(1_000_000 + 60 * 60 * 1000 + 2);
    expect(listFilePartCacheEntries()).toEqual([]);
  });

  it('keeps a mounted entry hot across capacity pressure', async () => {
    cacheHttp('part-mounted');
    const renderer = await mountProbe('part-mounted');

    for (let index = 0; index < 300; index += 1) {
      cacheHttp(`part-new-${index}`);
    }

    expect(getFilePartCacheEntry('part-mounted')).toBeDefined();
    expect(listFilePartCacheEntries()).toHaveLength(300);
    expect(textOf(renderer)).toBe(`${R2_URL}/part-mounted.png|ok`);
    renderer.unmount();
  });

  it('best-effort deletes the persisted cache file when an entry expires', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(2_000_000);
    cacheFilePart('part-disk', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const cacheUri = expectedCacheUri('part-disk', 'report.pdf');
    await vi.waitFor(() => {
      expect(getFilePartCacheEntry('part-disk')?.url).toBe(cacheUri);
    });

    now.mockReturnValue(2_000_000 + 30 * 60 * 1000 + 1);
    expect(listFilePartCacheEntries()).toEqual([]);
    expect(expoFileSystemMock.deletedUris).toContain(cacheUri);
  });

  it('keeps snapshots pure while rendering expired entries', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(4_000_000);
    const cacheUri = expectedCacheUri('part-expired-render', 'report.pdf');
    cacheFilePart('part-expired-render', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    await vi.waitFor(() => {
      expect(getFilePartCacheEntry('part-expired-render')?.url).toBe(cacheUri);
    });
    cacheHttp('part-fresh-render');

    now.mockReturnValue(4_000_000 + 30 * 60 * 1000 + 1);
    let deletedOnFirstRender: number | undefined = undefined;
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    await act(async () => {
      await Promise.resolve();
      ref.current = TestRenderer.create(
        createElement(CountingProbe, {
          partId: 'part-fresh-render',
          onRender: () => {
            deletedOnFirstRender ??= expoFileSystemMock.deletedUris.length;
          },
        })
      );
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }

    expect(deletedOnFirstRender).toBe(0);
    expect(expoFileSystemMock.deletedUris).toContain(cacheUri);
    expect(textOf(renderer)).toBe('none');
    expect(listFilePartCacheEntries()).toEqual([]);
    renderer.unmount();
  });

  it('keeps multiple mounted subscribers hot without re-entering eviction', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(5_000_000);
    for (let index = 0; index < 5; index += 1) {
      cacheHttp(`part-subscriber-${index}`);
    }
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    await act(async () => {
      await Promise.resolve();
      ref.current = TestRenderer.create(
        createElement(
          'View',
          null,
          ...Array.from({ length: 5 }, (_, index) =>
            createElement(EntryProbe, { key: index, partId: `part-subscriber-${index}` })
          )
        )
      );
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }

    now.mockReturnValue(5_000_000 + 30 * 60 * 1000 + 1);
    await act(async () => {
      await Promise.resolve();
      expect(listFilePartCacheEntries()).toHaveLength(5);
    });

    const texts = renderer.root
      .findAll(node => typeof node.type === 'string' && (node.type as string) === 'Text')
      .map(node => node.props.children as string);
    expect(texts).toEqual(
      Array.from({ length: 5 }, (_, index) => `${R2_URL}/part-subscriber-${index}.png|ok`)
    );
    renderer.unmount();
  });

  it('evicts least-recently-used byte-bearing entries over the byte budget and keeps zero-byte entries', async () => {
    cacheHttp('part-zero-http');
    cacheFilePart('part-zero-ref', {
      url: `file:///tmp/attachments/agent-1/user-1/${uuid}/zero.png`,
      mime: 'image/png',
      filename: 'zero.png',
    });
    for (let index = 0; index < 68; index += 1) {
      cacheFilePart(`part-large-${index}`, {
        url: LARGE_DATA_URL,
        mime: 'application/pdf',
        filename: `large-${index}.pdf`,
      });
      // eslint-disable-next-line no-await-in-loop -- each settled write exercises LRU eviction for the next
      await drainCacheWrites();
    }
    await drainCacheWrites();

    expect(getFilePartCacheEntry('part-zero-http')).toBeDefined();
    expect(getFilePartCacheEntry('part-zero-ref')).toBeDefined();
    expect(getFilePartCacheEntry('part-large-0')).toBeUndefined();
    expect(getFilePartCacheEntry('part-large-1')).toBeUndefined();
    expect(getFilePartCacheEntry('part-large-2')).toBeDefined();
    expect(getFilePartCacheEntry('part-large-67')).toBeDefined();
    expect(listFilePartCacheEntries()).toHaveLength(68);
    expect(expoFileSystemMock.deletedUris).toContain(
      expectedCacheUri('part-large-0', 'large-0.pdf', 1)
    );
    expect(expoFileSystemMock.deletedUris).toContain(
      expectedCacheUri('part-large-1', 'large-1.pdf', 2)
    );
  });

  it('subtracts replaced bytes when an entry is overwritten', async () => {
    for (let index = 0; index < 66; index += 1) {
      cacheFilePart(`part-large-${index}`, {
        url: LARGE_DATA_URL,
        mime: 'application/pdf',
        filename: `large-${index}.pdf`,
      });
    }
    await drainCacheWrites();

    overwriteFilePartCacheEntry('part-large-0', {
      url: `${R2_URL}/replaced.png`,
      mime: 'image/png',
    });
    cacheFilePart('part-large-66', {
      url: LARGE_DATA_URL,
      mime: 'application/pdf',
      filename: 'large-66.pdf',
    });
    await drainCacheWrites();

    expect(getFilePartCacheEntry('part-large-0')?.url).toBe(`${R2_URL}/replaced.png`);
    expect(getFilePartCacheEntry('part-large-1')).toBeDefined();
    expect(getFilePartCacheEntry('part-large-66')).toBeDefined();
    expect(listFilePartCacheEntries()).toHaveLength(67);
  });

  it('keeps byte-budget entries pinned by a subscriber until unmount reclaims them', async () => {
    // Each attachment decodes to 100.5 MiB, so two entries exceed the 200 MiB budget.
    const BIG_DATA_URL = `data:application/pdf;base64,${'A'.repeat(134 * 1024 * 1024)}`;
    cacheFilePart('part-pinned-big', {
      url: BIG_DATA_URL,
      mime: 'application/pdf',
      filename: 'pinned.pdf',
    });
    await drainCacheWrites();
    const renderer = await mountProbe('part-pinned-big');

    cacheFilePart('part-new-big', {
      url: BIG_DATA_URL,
      mime: 'application/pdf',
      filename: 'new.pdf',
    });
    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-pinned-big')).toBeDefined();
    // Touch the newer entry last so the pinned one is the LRU candidate on unmount.
    expect(getFilePartCacheEntry('part-new-big')).toBeDefined();

    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
    expect(getFilePartCacheEntry('part-pinned-big')).toBeUndefined();
    expect(getFilePartCacheEntry('part-new-big')).toBeDefined();
    expect(expoFileSystemMock.deletedUris).toContain(
      expectedCacheUri('part-pinned-big', 'pinned.pdf')
    );
  });

  it('resets byte accounting on clear and test reset', async () => {
    const cacheLargeBatch = async (prefix: string): Promise<void> => {
      for (let index = 0; index < 66; index += 1) {
        cacheFilePart(`${prefix}-${index}`, {
          url: LARGE_DATA_URL,
          mime: 'application/pdf',
          filename: `${prefix}-${index}.pdf`,
        });
      }
      await drainCacheWrites();
    };

    await cacheLargeBatch('before-clear');
    clearFilePartCache();
    await cacheLargeBatch('after-clear');
    expect(listFilePartCacheEntries()).toHaveLength(66);

    __resetFilePartCacheForTests();
    await cacheLargeBatch('after-reset');
    expect(listFilePartCacheEntries()).toHaveLength(66);
  });

  it('does not evict an in-flight data: write while it is pending', async () => {
    const write = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(function FilePending(
      _directory: { name?: string },
      filename: string
    ) {
      const instance = {
        uri: `file:///cache/session-file-parts/${filename}`,
        write: vi.fn(() => write.promise),
        filename,
      };
      fileInstances.push(instance);
      return instance;
    });

    const now = vi.spyOn(Date, 'now').mockReturnValue(3_000_000);
    cacheFilePart('part-pending', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    for (let index = 0; index < 300; index += 1) {
      cacheHttp(`part-${index}`);
    }
    expect(getFilePartCacheEntry('part-pending')).toHaveProperty('writePending', true);

    write.resolve(undefined);
    await drainCacheWrites();
    now.mockReturnValue(3_000_000);
    expect(getFilePartCacheEntry('part-pending')?.url).toBe(
      expectedCacheUri('part-pending', 'report.pdf')
    );
    expect(listFilePartCacheEntries()).toHaveLength(300);
  });
});

describe('inline data: write bounds', () => {
  const LARGE_DATA_URL = `data:application/pdf;base64,${'A'.repeat(4 * 1024 * 1024)}`;

  function pendingFileFactory(pending: Promise<undefined>) {
    return function PendingFile(_directory: { name?: string }, filename: string) {
      const instance = {
        uri: `file:///cache/session-file-parts/${filename}`,
        write: vi.fn(() => {
          expoFileSystemMock.markFileWritten(instance.uri);
          return pending;
        }),
        delete: () => {
          expoFileSystemMock.markFileDeleted(instance.uri);
        },
        filename,
      };
      fileInstances.push(instance);
      return instance;
    };
  }

  it('rejects oversized inline data: URLs before stripping or writing', () => {
    const oversizedBase64 = stringLikeDataUrl('data:application/pdf;base64,', 300 * 1024 * 1024);
    cacheFilePart('part-oversized-base64', {
      url: oversizedBase64,
      mime: 'application/pdf',
      filename: 'oversized.pdf',
    });
    const oversizedRaw = stringLikeDataUrl('data:application/pdf,', 300 * 1024 * 1024);
    cacheFilePart('part-oversized-raw', {
      url: oversizedRaw,
      mime: 'application/pdf',
      filename: 'oversized-raw.pdf',
    });
    overwriteFilePartCacheEntry('part-oversized-overwrite', {
      url: oversizedBase64,
      mime: 'application/pdf',
      filename: 'oversized.pdf',
    });

    expect(base64DataUrlMock.stripCalls).toBe(0);
    expect(fileInstances).toHaveLength(0);
    expect(getFilePartCacheEntry('part-oversized-base64')).toBeUndefined();
    expect(getFilePartCacheEntry('part-oversized-raw')).toBeUndefined();
    expect(getFilePartCacheEntry('part-oversized-overwrite')).toBeUndefined();
  });

  it('rejects oversized data: headers beyond the bounded inspection window', () => {
    const oversizedMime = 'a'.repeat(1024);
    const oversizedHeaderUrl = stringLikeDataUrl(
      `data:${oversizedMime};base64,QUJD`,
      300 * 1024 * 1024
    );
    cacheFilePart('part-oversized-header', {
      url: oversizedHeaderUrl,
      mime: oversizedMime,
      filename: 'oversized-header.pdf',
    });
    overwriteFilePartCacheEntry('part-oversized-header-overwrite', {
      url: oversizedHeaderUrl,
      mime: oversizedMime,
      filename: 'oversized-header.pdf',
    });

    expect(base64DataUrlMock.stripCalls).toBe(0);
    expect(fileInstances).toHaveLength(0);
    expect(getFilePartCacheEntry('part-oversized-header')).toBeUndefined();
    expect(getFilePartCacheEntry('part-oversized-header-overwrite')).toBeUndefined();
  });

  it('caps concurrent inline data: writes at eight and drains queued writes', async () => {
    const pendingResolvers: (() => void)[] = [];
    for (let index = 0; index < 12; index += 1) {
      expoFileSystemMock.File.mockImplementationOnce(function ControlledFile(
        _directory: { name?: string },
        filename: string
      ) {
        const instance = {
          uri: `file:///cache/session-file-parts/${filename}`,
          write: vi.fn(
            () =>
              new Promise<undefined>(resolve => {
                pendingResolvers.push(() => {
                  resolve(undefined);
                });
              })
          ),
          filename,
        };
        fileInstances.push(instance);
        return instance;
      });
    }

    for (let index = 0; index < 12; index += 1) {
      cacheFilePart(`part-concurrent-${index}`, {
        url: 'data:application/pdf;base64,QUJD',
        mime: 'application/pdf',
        filename: `concurrent-${index}.pdf`,
      });
    }

    expect(fileInstances).toHaveLength(8);
    expect(
      fileInstances.some(file => file.filename === 'part-concurrent-8-w9-concurrent-8.pdf')
    ).toBe(false);

    pendingResolvers.shift()?.();
    await drainCacheWrites();
    expect(fileInstances).toHaveLength(9);
    expect(fileInstances[8]?.filename).toBe('part-concurrent-8-w9-concurrent-8.pdf');

    for (const resolve of pendingResolvers.splice(0)) {
      resolve();
    }
    await drainCacheWrites();
    for (const resolve of pendingResolvers.splice(0)) {
      resolve();
    }
    await drainCacheWrites();
    expect(fileInstances).toHaveLength(12);
  });

  it('refuses new inline data: writes when pending bytes exceed the budget', async () => {
    for (let index = 0; index < 8; index += 1) {
      cacheFilePart(`part-small-${index}`, {
        url: 'data:application/pdf;base64,QUJD',
        mime: 'application/pdf',
        filename: `small-${index}.pdf`,
      });
    }
    for (let index = 0; index < 68; index += 1) {
      cacheFilePart(`part-large-${index}`, {
        url: LARGE_DATA_URL,
        mime: 'application/pdf',
        filename: `large-${index}.pdf`,
      });
    }

    expect(fileInstances.filter(file => file.filename.startsWith('part-large-'))).toHaveLength(0);

    await drainCacheWrites();

    expect(getFilePartCacheEntry('part-large-0')).toBeDefined();
    expect(getFilePartCacheEntry('part-large-65')).toBeDefined();
    expect(getFilePartCacheEntry('part-large-66')).toBeUndefined();
    expect(getFilePartCacheEntry('part-large-67')).toBeUndefined();
    const largeFiles = fileInstances
      .map(file => file.filename)
      .filter(filename => filename.startsWith('part-large-'));
    expect(largeFiles).toContain('part-large-0-w9-large-0.pdf');
    expect(largeFiles).toContain('part-large-65-w74-large-65.pdf');
    expect(largeFiles).not.toContain('part-large-66-w75-large-66.pdf');
    expect(largeFiles).toHaveLength(66);
  });

  it('drops an oversized raw data: fallback when an inline write fails', async () => {
    const rawUrl = stringLikeDataUrl('data:application/pdf;base64,', 220 * 1024 * 1024);
    expoFileSystemMock.File.mockImplementationOnce(function FailingFile(
      _directory: { name?: string },
      filename: string
    ) {
      const instance = {
        uri: `file:///cache/session-file-parts/${filename}`,
        write: vi.fn(() => Promise.reject(new Error('disk full'))),
        delete: () => {
          expoFileSystemMock.markFileDeleted(instance.uri);
        },
        filename,
      };
      fileInstances.push(instance);
      return instance;
    });

    cacheFilePart('part-fallback-failed', {
      url: rawUrl,
      mime: 'application/pdf',
      filename: 'fallback-failed.pdf',
    });
    await drainCacheWrites();

    expect(fileInstances).toHaveLength(1);
    expect(fileInstances[0]?.write).toHaveBeenCalledTimes(1);
    expect(expoFileSystemMock.deletedUris).toContain(
      expectedCacheUri('part-fallback-failed', 'fallback-failed.pdf')
    );
    expect(getFilePartCacheEntry('part-fallback-failed')).toBeUndefined();
  });

  it('drops an oversized raw data: fallback when an inline write settles stale', async () => {
    const rawUrl = stringLikeDataUrl('data:application/pdf;base64,', 220 * 1024 * 1024);
    const write = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(write.promise));

    cacheFilePart('part-fallback-stale', {
      url: rawUrl,
      mime: 'application/pdf',
      filename: 'fallback-stale.pdf',
    });
    await drainCacheWrites();
    expect(fileInstances).toHaveLength(1);
    expect(fileInstances[0]?.write).toHaveBeenCalledTimes(1);
    setSignOutActive(true);
    write.resolve(undefined);
    await drainCacheWrites();
    setSignOutActive(false);

    expect(expoFileSystemMock.deletedUris).toContain(
      expectedCacheUri('part-fallback-stale', 'fallback-stale.pdf')
    );
    expect(getFilePartCacheEntry('part-fallback-stale')).toBeUndefined();
  });

  it('settles a pending entry when an overwrite settles stale', async () => {
    const firstWrite = Promise.withResolvers<undefined>();
    const secondWrite = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(firstWrite.promise));
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(secondWrite.promise));

    cacheFilePart('part-overwrite-stale', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'first.pdf',
    });
    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-overwrite-stale')).toHaveProperty('writePending', true);

    overwriteFilePartCacheEntry('part-overwrite-stale', {
      url: 'data:application/pdf;base64,REVG',
      mime: 'application/pdf',
      filename: 'second.pdf',
    });
    await drainCacheWrites();
    setSignOutActive(true);
    secondWrite.resolve(undefined);
    await drainCacheWrites();
    setSignOutActive(false);

    expect(getFilePartCacheEntry('part-overwrite-stale')).not.toHaveProperty('writePending');
    expect(getFilePartCacheEntry('part-overwrite-stale')?.url).toBe(
      'data:application/pdf;base64,REVG'
    );

    firstWrite.resolve(undefined);
    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-overwrite-stale')?.url).toBe(
      'data:application/pdf;base64,REVG'
    );
  });

  it('keeps an unsettled pending entry when an overwrite exceeds byte pressure', async () => {
    const baseDataUrl = `data:application/pdf;base64,${'A'.repeat(70 * 1024 * 1024)}`;
    cacheFilePart('part-pinned-a', {
      url: baseDataUrl,
      mime: 'application/pdf',
      filename: 'pinned-a.pdf',
    });
    cacheFilePart('part-pinned-b', {
      url: baseDataUrl,
      mime: 'application/pdf',
      filename: 'pinned-b.pdf',
    });
    await drainCacheWrites();
    const rendererA = await mountProbe('part-pinned-a');
    const rendererB = await mountProbe('part-pinned-b');

    const emptyWrite = Promise.withResolvers<undefined>();
    const overwriteWrite = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(emptyWrite.promise));
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(overwriteWrite.promise));

    cacheFilePart('part-empty-pending', {
      url: 'data:application/pdf;base64,',
      mime: 'application/pdf',
      filename: 'empty.pdf',
    });
    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-empty-pending')).toHaveProperty('writePending', true);

    const bigDataUrl = `data:application/pdf;base64,${'A'.repeat(134 * 1024 * 1024)}`;
    overwriteFilePartCacheEntry('part-empty-pending', {
      url: bigDataUrl,
      mime: 'application/pdf',
      filename: 'big.pdf',
    });
    cacheFilePart('part-trigger-pressure', {
      url: `${R2_URL}/part-trigger-pressure.png`,
      mime: 'image/png',
    });

    expect(getFilePartCacheEntry('part-empty-pending')).toHaveProperty('writePending', true);
    expect(getFilePartCacheEntry('part-pinned-a')).toBeDefined();
    expect(getFilePartCacheEntry('part-pinned-b')).toBeDefined();

    emptyWrite.resolve(undefined);
    overwriteWrite.resolve(undefined);
    await drainCacheWrites();
    const bigUri = fileInstances.find(file => file.filename.endsWith('-big.pdf'))?.uri;
    expect(bigUri).toBeDefined();
    expect(getFilePartCacheEntry('part-empty-pending')?.url).toBe(bigUri);
    expect(getFilePartCacheEntry('part-empty-pending')).not.toHaveProperty('writePending');
    await act(async () => {
      await Promise.resolve();
      rendererA.unmount();
      rendererB.unmount();
    });
  });

  it('cancels a pending data: write when overwritten with a resolved URL', async () => {
    const write = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(write.promise));

    cacheFilePart('part-overwrite-pending', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const oldUri = fileInstances[0]?.uri;
    await drainCacheWrites();

    overwriteFilePartCacheEntry('part-overwrite-pending', {
      url: `${R2_URL}/fresh.pdf`,
      mime: 'application/pdf',
      filename: 'fresh.pdf',
    });
    write.resolve(undefined);
    await drainCacheWrites();

    expect(getFilePartCacheEntry('part-overwrite-pending')?.url).toBe(`${R2_URL}/fresh.pdf`);
    expect(getFilePartCacheEntry('part-overwrite-pending')).not.toHaveProperty('writePending');
    expect(oldUri).toBeDefined();
    expect(expoFileSystemMock.deletedUris).toContain(oldUri);
  });

  it('refuses an overwrite rather than cancelling an in-flight unpublished write over budget', async () => {
    const bigDataUrl = stringLikeBase64DataUrl('data:application/pdf;base64,', 105 * 1024 * 1024);
    const writeA = Promise.withResolvers<undefined>();
    const writeB = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(writeA.promise));
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(writeB.promise));

    overwriteFilePartCacheEntry('part-ghost-a', {
      url: bigDataUrl,
      mime: 'application/pdf',
      filename: 'a.pdf',
    });
    const uriA = fileInstances[0]?.uri;
    overwriteFilePartCacheEntry('part-ghost-b', {
      url: bigDataUrl,
      mime: 'application/pdf',
      filename: 'b.pdf',
    });

    expect(uriA).toBeDefined();
    expect(fileInstances).toHaveLength(1);
    writeA.resolve(undefined);
    await drainCacheWrites();

    expect(getFilePartCacheEntry('part-ghost-a')?.url).toBe(uriA);
    expect(getFilePartCacheEntry('part-ghost-b')).toBeUndefined();

    overwriteFilePartCacheEntry('part-ghost-b', {
      url: bigDataUrl,
      mime: 'application/pdf',
      filename: 'b.pdf',
    });
    const uriB = fileInstances[1]?.uri;
    expect(uriB).toBeDefined();
    expect(expoFileSystemMock.deletedUris).toContain(uriA);

    writeB.resolve(undefined);
    await drainCacheWrites();

    expect(getFilePartCacheEntry('part-ghost-a')).toBeUndefined();
    expect(getFilePartCacheEntry('part-ghost-b')?.url).toBe(
      expectedCacheUri('part-ghost-b', 'b.pdf', 2)
    );
  });

  it('keeps a mounted overwrite reservation from evicting unrelated settled entries', async () => {
    cacheFilePart('part-mounted-overwrite', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'mounted.pdf',
    });
    await drainCacheWrites();
    const renderer = await mountProbe('part-mounted-overwrite');

    cacheFilePart('part-unpinned-big', {
      url: stringLikeBase64DataUrl('data:application/pdf;base64,', 140 * 1024 * 1024),
      mime: 'application/pdf',
      filename: 'unpinned.pdf',
    });
    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-unpinned-big')).toBeDefined();

    const overwriteWrite = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(overwriteWrite.promise));
    overwriteFilePartCacheEntry('part-mounted-overwrite', {
      url: stringLikeBase64DataUrl('data:application/pdf;base64,', 110 * 1024 * 1024),
      mime: 'application/pdf',
      filename: 'overwrite.pdf',
    });
    expect(getFilePartCacheEntry('part-unpinned-big')).toBeDefined();

    cacheFilePart('part-trigger-pressure', {
      url: `${R2_URL}/part-trigger-pressure.png`,
      mime: 'image/png',
    });
    expect(getFilePartCacheEntry('part-unpinned-big')).toBeDefined();

    overwriteWrite.resolve(undefined);
    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-mounted-overwrite')).not.toHaveProperty('writePending');
    expect(getFilePartCacheEntry('part-mounted-overwrite')?.url).toContain('overwrite.pdf');
    expect(getFilePartCacheEntry('part-unpinned-big')).toBeDefined();
    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('keeps a pending inline write protected when mounted entries exceed the byte budget', async () => {
    const bigDataUrl = `data:application/pdf;base64,${'A'.repeat(134 * 1024 * 1024)}`;
    cacheFilePart('part-mounted-big', {
      url: bigDataUrl,
      mime: 'application/pdf',
      filename: 'mounted.pdf',
    });
    await drainCacheWrites();
    const renderer = await mountProbe('part-mounted-big');
    const pendingWrite = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(pendingWrite.promise));

    cacheFilePart('part-pending-big', {
      url: bigDataUrl,
      mime: 'application/pdf',
      filename: 'pending.pdf',
    });
    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-pending-big')).toHaveProperty('writePending', true);

    cacheFilePart('part-trigger-pressure', {
      url: `${R2_URL}/part-trigger-pressure.png`,
      mime: 'image/png',
    });

    expect(getFilePartCacheEntry('part-pending-big')).toHaveProperty('writePending', true);
    pendingWrite.resolve(undefined);
    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-pending-big')).not.toHaveProperty('writePending');
    expect(getFilePartCacheEntry('part-pending-big')?.url).toContain('pending.pdf');
    await act(async () => {
      await Promise.resolve();
      renderer.unmount();
    });
  });

  it('uses distinct cache filenames for overlapping writes to one part', async () => {
    const writeA = Promise.withResolvers<undefined>();
    const writeB = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(writeA.promise));
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(writeB.promise));

    cacheFilePart('part-overlap', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const uriA = fileInstances[0]?.uri;
    await drainCacheWrites();

    overwriteFilePartCacheEntry('part-overlap', {
      url: 'data:application/pdf;base64,REVG',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const uriB = fileInstances[1]?.uri;
    expect(uriA).toBeDefined();
    expect(uriB).toBeDefined();
    expect(uriB).not.toBe(uriA);

    writeA.resolve(undefined);
    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-overlap')).toHaveProperty('writePending', true);
    expect(expoFileSystemMock.deletedUris).toContain(uriA);
    expect(expoFileSystemMock.deletedUris).not.toContain(uriB);

    writeB.resolve(undefined);
    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-overlap')?.url).toBe(uriB);
    expect(getFilePartCacheEntry('part-overlap')).not.toHaveProperty('writePending');
    expect(expoFileSystemMock.deletedUris).not.toContain(uriB);
  });

  it('uses a distinct cache filename for an overwrite after the prior write settled', async () => {
    cacheFilePart('part-sequential', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    await drainCacheWrites();
    const firstUri = fileInstances[0]?.uri;
    expect(firstUri).toBeDefined();

    overwriteFilePartCacheEntry('part-sequential', {
      url: 'data:application/pdf;base64,REVG',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const secondUri = fileInstances[1]?.uri;
    expect(secondUri).toBeDefined();
    expect(secondUri).not.toBe(firstUri);

    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-sequential')?.url).toBe(secondUri);
    expect(expoFileSystemMock.deletedUris).toContain(firstUri);
    expect(expoFileSystemMock.deletedUris).not.toContain(secondUri);
  });

  it('keeps write-id-scoped filenames distinct from a part id with a matching suffix', async () => {
    const writeA = Promise.withResolvers<undefined>();
    const writeB = Promise.withResolvers<undefined>();
    const writeC = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(writeA.promise));
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(writeB.promise));
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(writeC.promise));

    cacheFilePart('part-scope', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    overwriteFilePartCacheEntry('part-scope', {
      url: 'data:application/pdf;base64,REVG',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    cacheFilePart('part-scope-w2', {
      url: 'data:application/pdf;base64,R0hJ',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });

    expect(fileInstances).toHaveLength(3);
    expect(new Set(fileInstances.map(file => file.uri)).size).toBe(3);

    writeA.resolve(undefined);
    writeB.resolve(undefined);
    writeC.resolve(undefined);
    await drainCacheWrites();
  });

  it('keeps the newer published bytes when a superseded write resolves later', async () => {
    const writeA = Promise.withResolvers<undefined>();
    const writeB = Promise.withResolvers<undefined>();
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(writeA.promise));
    expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(writeB.promise));

    cacheFilePart('part-overlap-late', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const uriA = fileInstances[0]?.uri;
    await drainCacheWrites();

    overwriteFilePartCacheEntry('part-overlap-late', {
      url: 'data:application/pdf;base64,REVG',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    const uriB = fileInstances[1]?.uri;

    writeB.resolve(undefined);
    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-overlap-late')?.url).toBe(uriB);

    writeA.resolve(undefined);
    await drainCacheWrites();
    expect(getFilePartCacheEntry('part-overlap-late')?.url).toBe(uriB);
    expect(expoFileSystemMock.deletedUris).toContain(uriA);
    expect(expoFileSystemMock.deletedUris).not.toContain(uriB);
  });

  it('preserves a settled entry when an overwrite fallback exceeds the budget', async () => {
    cacheFilePart('part-overwrite-fallback', {
      url: 'data:application/pdf;base64,QUJD',
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    await drainCacheWrites();
    const existing = getFilePartCacheEntry('part-overwrite-fallback');
    const existingUri = existing?.url;
    expect(existingUri).toBeDefined();

    expoFileSystemMock.File.mockImplementationOnce(function FailingFile(
      _directory: { name?: string },
      filename: string
    ) {
      const instance = {
        uri: `file:///cache/session-file-parts/${filename}`,
        write: vi.fn(() => Promise.reject(new Error('disk full'))),
        delete: () => {
          expoFileSystemMock.markFileDeleted(instance.uri);
        },
        filename,
      };
      fileInstances.push(instance);
      return instance;
    });
    const rawUrl = stringLikeDataUrl('data:application/pdf;base64,', 220 * 1024 * 1024);
    overwriteFilePartCacheEntry('part-overwrite-fallback', {
      url: rawUrl,
      mime: 'application/pdf',
      filename: 'report.pdf',
    });
    await drainCacheWrites();

    expect(getFilePartCacheEntry('part-overwrite-fallback')).toEqual(existing);
    expect(getFilePartCacheEntry('part-overwrite-fallback')?.url).toBe(existingUri);
    expect(expoFileSystemMock.deletedUris).not.toContain(existingUri);
  });

  it('keeps old-generation writes counted against concurrency after a reset', async () => {
    const oldWrites = Array.from({ length: 8 }, () => Promise.withResolvers<undefined>());
    for (const oldWrite of oldWrites) {
      expoFileSystemMock.File.mockImplementationOnce(pendingFileFactory(oldWrite.promise));
    }
    for (let index = 0; index < 8; index += 1) {
      cacheFilePart(`part-old-gen-${index}`, {
        url: 'data:application/pdf;base64,QUJD',
        mime: 'application/pdf',
        filename: `old-${index}.pdf`,
      });
    }
    expect(fileInstances).toHaveLength(8);

    clearFilePartCache();
    cacheFilePart('part-new-gen', {
      url: 'data:application/pdf;base64,REVG',
      mime: 'application/pdf',
      filename: 'new.pdf',
    });
    await drainCacheWrites();
    expect(fileInstances).toHaveLength(8);

    oldWrites[0]?.resolve(undefined);
    await drainCacheWrites();
    expect(fileInstances).toHaveLength(9);
    expect(getFilePartCacheEntry('part-new-gen')?.url).toContain('new.pdf');

    for (const oldWrite of oldWrites.slice(1)) {
      oldWrite.resolve(undefined);
    }
    await drainCacheWrites();
  });
});
