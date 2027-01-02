/* eslint-disable max-lines -- cohesive unit suite for the tool attachment cache: naming, dedupe, write lifetime, reset fencing, and hook subscription paths share one mock harness */
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetToolCardImageCacheForTests,
  cacheToolAttachment as cacheToolAttachmentForSession,
  clearToolCardImageCache,
  extensionForImageMime,
  extensionForMime,
  getToolCardImageUri as getToolCardImageUriForSession,
  isToolCardImagePending as isToolCardImagePendingForSession,
  MAX_CACHED_ATTACHMENTS,
  toolAttachmentCacheKey,
  toolAttachmentKindForMime,
  useToolCardImageUri as useToolCardImageUriForSession,
} from '@/components/agents/tool-card-image-cache';
import { stripDataUrlBase64Prefix } from '@/lib/base64-data-url';
import { SHARE_DOWNLOAD_MAX_BYTES } from '@/lib/share-remote-file';
import type * as ShareRemoteFileModule from '@/lib/share-remote-file';

type FileInstance = {
  exists: boolean;
  size: number;
  uri: string;
  written?: { content: string; encoding?: string };
  write: (content: string, options?: { encoding?: string }) => Promise<void>;
  move: (destination: unknown, options?: { overwrite?: boolean }) => Promise<void>;
  delete?: () => void;
  directory?: { name?: string };
  filename: string;
};

const fileInstances: FileInstance[] = [];

const expoFileSystemMock = vi.hoisted(() => {
  const directoryCreate = vi.fn();
  const directoryDelete = vi.fn();
  const directoryList = vi.fn<() => object[]>(() => []);
  const Directory = vi.fn(function DirectoryMock(_base: unknown, name: string) {
    return {
      name,
      create: directoryCreate,
      exists: true,
      delete: directoryDelete,
      list: directoryList,
    };
  });
  const File = vi.fn(function FileMock(
    directory: { name?: string },
    filename: string
  ): FileInstance {
    const instance: FileInstance = {
      exists: false,
      size: 0,
      uri: `file:///cache/tool-card-images/${filename}`,
      write: (content: string, options?: { encoding?: string }) => {
        instance.written = { content, encoding: options?.encoding };
        return Promise.resolve();
      },
      move: vi.fn(() => Promise.resolve()),
      delete: vi.fn(() => undefined),
      filename,
      directory,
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
    directoryList,
  };
});

vi.mock('expo-file-system', () => ({
  Directory: expoFileSystemMock.Directory,
  File: expoFileSystemMock.File,
  Paths: expoFileSystemMock.Paths,
}));

vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));

vi.mock('expo-sharing', () => ({
  isAvailableAsync: vi.fn(),
  shareAsync: vi.fn(),
}));

vi.mock('@/lib/share-remote-file', async importOriginal => {
  const actual = await importOriginal<typeof ShareRemoteFileModule>();
  return {
    SHARE_DOWNLOAD_MAX_BYTES: actual.SHARE_DOWNLOAD_MAX_BYTES,
    getSafeCacheFilename: ({ id, filename }: { id: string; filename: string }) => {
      const sanitized = filename.replaceAll(/[^a-zA-Z0-9._-]/g, '_');
      const parsed = JSON.parse(id) as unknown;
      if (Array.isArray(parsed) && parsed.length === 3) {
        const [kind, sessionId, partId] = parsed as [string, string, string];
        const legacyPart = kind === 'file' ? `file-${partId}` : partId;
        const scoped = sessionId === 'session-1' ? legacyPart : `${sessionId}-${legacyPart}`;
        return `${scoped}-${sanitized}`;
      }
      return `${id}-${sanitized}`;
    },
  };
});

const TEST_SESSION = 'session-1';

function cacheToolAttachment(
  partId: string,
  attachment: Readonly<{ mime: string; dataUrl: string; filename?: string }>
): void {
  cacheToolAttachmentForSession(TEST_SESSION, partId, attachment);
}

function getToolCardImageUri(partId: string, kind: 'image' | 'file' = 'image'): string | undefined {
  return getToolCardImageUriForSession(TEST_SESSION, partId, kind);
}

function isToolCardImagePending(partId: string, kind: 'image' | 'file' = 'image'): boolean {
  return isToolCardImagePendingForSession(TEST_SESSION, partId, kind);
}

function useToolCardImageUri(
  partId: string,
  enabled = true,
  kind: 'image' | 'file' = 'image'
): string | undefined {
  return useToolCardImageUriForSession(TEST_SESSION, partId, enabled, kind);
}

beforeEach(() => {
  vi.clearAllMocks();
  fileInstances.length = 0;
  __resetToolCardImageCacheForTests();
});

/** Yield through enough microtask turns for queued probe continuations to settle. */
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/** Drain the fire-and-forget write continuations, for "nothing further landed" checks. */
async function drainCacheWrites(): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(() => {
      resolve();
    }, 0);
  });
  await flushMicrotasks();
  await new Promise<void>(resolve => {
    setTimeout(() => {
      resolve();
    }, 0);
  });
  await flushMicrotasks();
}

/** Advance one event-loop turn and let its microtask continuations settle. */
async function nextEventLoopTurn(): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(() => {
      resolve();
    }, 0);
  });
  await flushMicrotasks();
}

/** Assert that no event-loop turn records more than eight final cache files. */
async function expectBoundedProbeTurns(total: number, turnsLeft = 60): Promise<void> {
  let previous = finalInstances().length;
  const step = async (remaining: number): Promise<void> => {
    if (remaining === 0 || finalInstances().length >= total) {
      return;
    }
    await nextEventLoopTurn();
    const current = finalInstances().length;
    expect(current - previous).toBeGreaterThanOrEqual(0);
    expect(current - previous).toBeLessThanOrEqual(8);
    previous = current;
    await step(remaining - 1);
  };
  await step(turnsLeft);
}

/** The instance created for a final cache name — the exists-check target. */
function finalInstanceFor(finalName: string): FileInstance | undefined {
  return fileInstances.find(instance => instance.filename === finalName);
}

/** The latest `<final>.tmp-<n>` sibling created for a part's write attempts. */
function tempInstanceFor(finalName: string): FileInstance | undefined {
  const temps = fileInstances.filter(instance => instance.filename.startsWith(`${finalName}.tmp-`));
  return temps.at(-1);
}

/** Instances created for final cache names (every write also builds one temp sibling). */
function finalInstances(): FileInstance[] {
  return fileInstances.filter(instance => !instance.filename.includes('.tmp-'));
}

/**
 * Queues the two one-shot File mocks a write attempt builds: the final-name
 * instance (default mock) and the `<final>.tmp-<n>` sibling whose `write` is
 * the pending/failing one. The default factory is re-entered so every other
 * member keeps its default behavior.
 */
function mockTempWrite(write: () => Promise<void>): void {
  const defaultFactory = expoFileSystemMock.File.getMockImplementation();
  expoFileSystemMock.File.mockImplementationOnce(function FileFinal(
    directory: { name?: string },
    filename: string
  ) {
    const existing = defaultFactory?.(directory, filename) as FileInstance;
    expoFileSystemMock.File.mockImplementationOnce(function FileTemp(
      dir: { name?: string },
      name: string
    ) {
      const instance: FileInstance = {
        ...(defaultFactory?.(dir, name) as FileInstance),
        write: vi.fn(write),
      };
      fileInstances.push(instance);
      return instance;
    });
    return existing;
  });
}

describe('toolAttachmentKindForMime', () => {
  it('classifies image mimes separately from file mimes', () => {
    expect(toolAttachmentKindForMime('image/png')).toBe('image');
    expect(toolAttachmentKindForMime('application/pdf')).toBe('file');
    expect(toolAttachmentKindForMime('text/plain')).toBe('file');
  });
});

describe('toolAttachmentCacheKey', () => {
  it('scopes the key to kind, session, and part id injectively', () => {
    expect(toolAttachmentCacheKey('session-1', 'part-1', 'image')).toBe(
      JSON.stringify(['image', 'session-1', 'part-1'])
    );
    expect(toolAttachmentCacheKey('session-1', 'part-1', 'file')).toBe(
      JSON.stringify(['file', 'session-1', 'part-1'])
    );
    expect(toolAttachmentCacheKey('session-1', 'part-1', 'file')).not.toBe(
      toolAttachmentCacheKey('session-1', 'part-1', 'image')
    );
    expect(toolAttachmentCacheKey('session-1', 'part-1', 'image')).not.toBe(
      toolAttachmentCacheKey('session-2', 'part-1', 'image')
    );
  });

  it('does not collide on delimiters or long ids', () => {
    expect(toolAttachmentCacheKey('a\0b', 'c', 'file')).not.toBe(
      toolAttachmentCacheKey('a', 'b\0c', 'file')
    );
    expect(toolAttachmentCacheKey('x'.repeat(200), 'part-1', 'image')).not.toBe(
      toolAttachmentCacheKey(`${'x'.repeat(200)}y`, 'part-1', 'image')
    );
  });
});

describe('session-scoped attachment isolation', () => {
  it('keeps the same part id isolated across sessions in memory and on disk', async () => {
    cacheToolAttachmentForSession('session-a', 'part-1', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
    });
    await vi.waitFor(() => {
      expect(getToolCardImageUriForSession('session-a', 'part-1')).toBe(
        'file:///cache/tool-card-images/session-a-part-1.png'
      );
    });
    expect(getToolCardImageUriForSession('session-b', 'part-1')).toBeUndefined();
    expect(isToolCardImagePendingForSession('session-b', 'part-1')).toBe(false);

    cacheToolAttachmentForSession('session-b', 'part-1', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,BBB',
    });
    await vi.waitFor(() => {
      expect(getToolCardImageUriForSession('session-b', 'part-1')).toBe(
        'file:///cache/tool-card-images/session-b-part-1.png'
      );
    });
    expect(getToolCardImageUriForSession('session-a', 'part-1')).toBe(
      'file:///cache/tool-card-images/session-a-part-1.png'
    );
    expect(tempInstanceFor('session-a-part-1.png')?.written).toEqual({
      content: 'AAA',
      encoding: 'base64',
    });
    expect(tempInstanceFor('session-b-part-1.png')?.written).toEqual({
      content: 'BBB',
      encoding: 'base64',
    });
    expect(finalInstances()).toHaveLength(2);
  });

  it('fails closed without a non-empty session scope', async () => {
    cacheToolAttachmentForSession(null, 'part-1', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
    });
    cacheToolAttachmentForSession('', 'part-1', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,BBB',
    });
    await drainCacheWrites();
    expect(fileInstances).toHaveLength(0);
    expect(getToolCardImageUriForSession(null, 'part-1')).toBeUndefined();
    expect(getToolCardImageUriForSession('', 'part-1')).toBeUndefined();
    expect(isToolCardImagePendingForSession(null, 'part-1')).toBe(false);
    expect(isToolCardImagePendingForSession('', 'part-1')).toBe(false);

    cacheToolAttachmentForSession('session-1', 'part-1', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,CCC',
    });
    await vi.waitFor(() => {
      expect(getToolCardImageUriForSession('session-1', 'part-1')).toBe(
        'file:///cache/tool-card-images/part-1.png'
      );
    });
    expect(getToolCardImageUriForSession(null, 'part-1')).toBeUndefined();
    expect(getToolCardImageUriForSession('', 'part-1')).toBeUndefined();
  });
});

describe('extensionForImageMime', () => {
  it('maps png and jpeg, and passes other subtypes through', () => {
    expect(extensionForImageMime('image/png')).toBe('png');
    expect(extensionForImageMime('image/jpeg')).toBe('jpg');
    expect(extensionForImageMime('image/webp')).toBe('webp');
  });
});

describe('extensionForMime', () => {
  it('maps image mimes identically to extensionForImageMime', () => {
    expect(extensionForMime('image/png')).toBe('png');
    expect(extensionForMime('image/jpeg')).toBe('jpg');
    expect(extensionForMime('image/webp')).toBe('webp');
  });

  it('extracts the subtype for non-image mimes', () => {
    expect(extensionForMime('application/pdf')).toBe('pdf');
    expect(extensionForMime('text/plain')).toBe('plain');
    expect(
      extensionForMime('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    ).toBe('vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  });

  it('falls back to bin for malformed or empty mimes', () => {
    expect(extensionForMime('')).toBe('bin');
    expect(extensionForMime('invalid')).toBe('bin');
    expect(extensionForMime('text/')).toBe('bin');
  });
});

describe('stripDataUrlBase64Prefix', () => {
  it('strips the mime-specific data URL prefix', () => {
    expect(stripDataUrlBase64Prefix('data:image/png;base64,AAA', 'image/png')).toBe('AAA');
    expect(stripDataUrlBase64Prefix('data:image/jpeg;base64,/9j/', 'image/jpeg')).toBe('/9j/');
  });

  it('returns undefined for a non-data URL', () => {
    expect(stripDataUrlBase64Prefix('https://example.com/a.png', 'image/png')).toBeUndefined();
  });
});

describe('cacheToolAttachment image naming and safety', () => {
  it('writes base64 payload under a mime-derived filename and exposes the file URI', async () => {
    cacheToolAttachment('part-1', { mime: 'image/png', dataUrl: 'data:image/png;base64,QUJD' });

    expect(expoFileSystemMock.Directory).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-1')).toBe('file:///cache/tool-card-images/part-1.png');
    });
    expect(expoFileSystemMock.Directory).toHaveBeenCalledWith('file:///cache', 'tool-card-images');
    expect(expoFileSystemMock.directoryCreate).toHaveBeenCalledWith({
      idempotent: true,
      intermediates: true,
    });
    expect(expoFileSystemMock.File).toHaveBeenCalled();
    const file = tempInstanceFor('part-1.png');
    expect(file?.filename).toMatch(/^part-1\.png\.tmp-\d+$/);
    expect(file?.written).toEqual({ content: 'QUJD', encoding: 'base64' });
  });

  it('derives jpg for image/jpeg', async () => {
    cacheToolAttachment('part-jpg', { mime: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,AAA' });
    await vi.waitFor(() => {
      expect(fileInstances[0]?.filename).toBe('part-jpg.jpg');
    });
  });

  it('does not rewrite when the same part id is cached twice (Set dedupe)', async () => {
    cacheToolAttachment('part-1', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    cacheToolAttachment('part-1', { mime: 'image/png', dataUrl: 'data:image/png;base64,BBB' });

    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-1')).toBe('file:///cache/tool-card-images/part-1.png');
    });
    expect(finalInstances()).toHaveLength(1);
    expect(tempInstanceFor('part-1.png')?.written).toEqual({
      content: 'AAA',
      encoding: 'base64',
    });
  });

  it('skips the write when the file already exists and still records the URI', async () => {
    // First construct will be the exists-check instance — seed exists=true
    // by making File return an existing file on first construction.
    const write = vi.fn<(content: string) => Promise<void>>(() => Promise.resolve());
    expoFileSystemMock.File.mockImplementationOnce(function FileExists(
      directory: { name?: string },
      filename: string
    ) {
      const instance = {
        exists: true,
        size: 2,
        uri: `file:///cache/tool-card-images/${filename}`,
        write,
        move: vi.fn(() => Promise.resolve()),
        delete: vi.fn(),
        filename,
        directory,
      };
      fileInstances.push(instance);
      return instance;
    });

    cacheToolAttachment('part-exists', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });

    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-exists')).toBe(
        'file:///cache/tool-card-images/part-exists.png'
      );
    });
    expect(write).not.toHaveBeenCalled();
    // Second call must still be deduped by the Set (no second File).
    cacheToolAttachment('part-exists', { mime: 'image/png', dataUrl: 'data:image/png;base64,BBB' });
    await drainCacheWrites();
    expect(fileInstances).toHaveLength(1);
  });

  it('latches the part after a failed write until the cache is cleared', async () => {
    mockTempWrite(() => Promise.reject(new Error('disk full')));

    expect(() => {
      cacheToolAttachment('part-fail', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    }).not.toThrow();

    await drainCacheWrites();
    expect(getToolCardImageUri('part-fail')).toBeUndefined();
    expect(isToolCardImagePending('part-fail')).toBe(false);

    // The failure latches the part: the next pass performs no file-system work
    // at all — no File construction, no retry — until a clear resets the latch.
    cacheToolAttachment('part-fail', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await drainCacheWrites();
    expect(finalInstances()).toHaveLength(1);
    expect(getToolCardImageUri('part-fail')).toBeUndefined();

    clearToolCardImageCache();
    cacheToolAttachment('part-fail', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-fail')).toBe('file:///cache/tool-card-images/part-fail.png');
    });
    expect(finalInstances()).toHaveLength(2);
    expect(tempInstanceFor('part-fail.png')?.written).toEqual({
      content: 'AAA',
      encoding: 'base64',
    });
  });

  it('never throws on invalid input', () => {
    expect(() => {
      cacheToolAttachment('part-x', { mime: 'image/png', dataUrl: 'not-a-data-url' });
    }).not.toThrow();
    expect(fileInstances).toHaveLength(0);
    expect(getToolCardImageUri('part-x')).toBeUndefined();
  });
});

describe('cacheToolAttachment', () => {
  it('writes base64 payload for a pdf attachment with a filename using getSafeCacheFilename', async () => {
    cacheToolAttachment('part-send', {
      mime: 'application/pdf',
      dataUrl: 'data:application/pdf;base64,QUJD',
      filename: 'report.pdf',
    });

    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-send', 'file')).toBe(
        'file:///cache/tool-card-images/file-part-send-report.pdf'
      );
    });
    expect(expoFileSystemMock.Directory).toHaveBeenCalledWith('file:///cache', 'tool-card-images');
    expect(expoFileSystemMock.directoryCreate).toHaveBeenCalledWith({
      idempotent: true,
      intermediates: true,
    });
    const file = tempInstanceFor('file-part-send-report.pdf');
    // getSafeCacheFilename({ id: 'file-part-send', filename: 'report.pdf' })
    //  → 'file-part-send-report.pdf' (after sanitization)
    expect(file?.filename).toMatch(/^file-part-send-report\.pdf\.tmp-\d+$/);
    expect(file?.written).toEqual({ content: 'QUJD', encoding: 'base64' });
  });

  it('caches image and file attachments for the same part id independently', async () => {
    cacheToolAttachment('part-mixed', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,QUFB',
    });
    cacheToolAttachment('part-mixed', {
      mime: 'application/pdf',
      dataUrl: 'data:application/pdf;base64,QUJD',
      filename: 'report.pdf',
    });

    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-mixed')).toBe(
        'file:///cache/tool-card-images/part-mixed.png'
      );
      expect(getToolCardImageUri('part-mixed', 'file')).toBe(
        'file:///cache/tool-card-images/file-part-mixed-report.pdf'
      );
    });
  });

  it('separates image and file on-disk names when the sanitized filenames match', async () => {
    cacheToolAttachment('part-same-name', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,QUFB',
      filename: 'report.pdf',
    });
    cacheToolAttachment('part-same-name', {
      mime: 'application/pdf',
      dataUrl: 'data:application/pdf;base64,QUJD',
      filename: 'report.pdf',
    });

    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-same-name')).toBe(
        'file:///cache/tool-card-images/part-same-name-report.pdf'
      );
      expect(getToolCardImageUri('part-same-name', 'file')).toBe(
        'file:///cache/tool-card-images/file-part-same-name-report.pdf'
      );
    });
  });

  it('uses extension-based naming when no filename is provided (image fallback)', async () => {
    cacheToolAttachment('part-img', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });

    await vi.waitFor(() => {
      expect(tempInstanceFor('part-img.png')?.written).toEqual({
        content: 'AAA',
        encoding: 'base64',
      });
    });
    expect(tempInstanceFor('part-img.png')?.filename).toMatch(/^part-img\.png\.tmp-\d+$/);
  });

  it('preserves _DOT_ in the partId, replacing only the appended final -_DOT_ suffix', async () => {
    cacheToolAttachment('part-_DOT_42', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
    });

    await vi.waitFor(() => {
      expect(tempInstanceFor('part-_DOT_42.png')?.written).toEqual({
        content: 'AAA',
        encoding: 'base64',
      });
    });
    const file = tempInstanceFor('part-_DOT_42.png');
    // partId "part-_DOT_42" + filename "_DOT_png" →
    //   mock getSafeCacheFilename → "part-_DOT_42-_DOT_png"
    //   _DOT_ in partId must survive; only final -_DOT_ before ext is replaced →
    //   "part-_DOT_42.png"
    expect(file?.filename).toMatch(/^part-_DOT_42\.png\.tmp-\d+$/);
  });

  it('deduplicates same part id across cacheToolAttachment calls', async () => {
    cacheToolAttachment('part-dup', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
      filename: 'img.png',
    });
    cacheToolAttachment('part-dup', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,BBB',
      filename: 'other.png',
    });

    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-dup')).toBe(
        'file:///cache/tool-card-images/part-dup-img.png'
      );
    });
    expect(finalInstances()).toHaveLength(1);
    expect(tempInstanceFor('part-dup-img.png')?.written).toEqual({
      content: 'AAA',
      encoding: 'base64',
    });
  });

  it('sanitizes special characters in the MIME subtype when no filename is provided', async () => {
    // The subtype "vnd.<script>alert" contains < and > which are unsafe in
    // filenames.  The safe-cache-filename logic must strip them.
    cacheToolAttachment('part-xss', {
      mime: 'application/vnd.<script>alert',
      dataUrl: 'data:application/vnd.<script>alert;base64,AAA',
    });

    await vi.waitFor(() => {
      expect(tempInstanceFor('file-part-xss.vnd._script_alert')?.written).toEqual({
        content: 'AAA',
        encoding: 'base64',
      });
    });
    const file = tempInstanceFor('file-part-xss.vnd._script_alert');
    // getSafeCacheFilename({ id: 'file-part-xss', filename: 'vnd.<script>alert' })
    // mock sanitizes → 'vnd._script_alert'
    expect(file?.filename).toMatch(/^file-part-xss\.vnd\._script_alert\.tmp-\d+$/);
  });

  it('routes a very long MIME subtype through the safe filename function', async () => {
    const longSubtype = 'x'.repeat(10_000);
    cacheToolAttachment('part-long', {
      mime: `application/${longSubtype}`,
      dataUrl: `data:application/${longSubtype};base64,AAA`,
    });

    await vi.waitFor(() => {
      expect(fileInstances[1]?.written).toEqual({ content: 'AAA', encoding: 'base64' });
    });
    const file = fileInstances[1];
    // The mock does not truncate, but the real getSafeCacheFilename bounds
    // to 255 bytes.  This test verifies the code path routes through the safe
    // function instead of raw concatenation (the temp sibling carries that
    // name plus the `.tmp-<n>` suffix).
    expect(file?.filename).toMatch(/^file-part-long\..*\.tmp-\d+$/);
  });

  it('shares the dedupe set across filename and extension-based calls', async () => {
    cacheToolAttachment('part-shared', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
    });
    cacheToolAttachment('part-shared', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,BBB',
      filename: 'name.png',
    });

    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-shared')).toBe(
        'file:///cache/tool-card-images/part-shared.png'
      );
    });
    expect(finalInstances()).toHaveLength(1);
    expect(finalInstances()[0]?.filename).toBe('part-shared.png');
  });
});

describe('clearToolCardImageCache', () => {
  it('deletes the cache directory and resets in-memory state', async () => {
    cacheToolAttachment('part-1', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-1')).toBe('file:///cache/tool-card-images/part-1.png');
    });

    clearToolCardImageCache();

    expect(expoFileSystemMock.directoryDelete).toHaveBeenCalledTimes(1);
    expect(getToolCardImageUri('part-1')).toBeUndefined();
    // The dedupe set reset, so the same part id can be cached again.
    cacheToolAttachment('part-1', { mime: 'image/png', dataUrl: 'data:image/png;base64,BBB' });
    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-1')).toBe('file:///cache/tool-card-images/part-1.png');
    });
    expect(finalInstances()).toHaveLength(2);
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
        delete: expoFileSystemMock.directoryDelete,
        list: expoFileSystemMock.directoryList,
      };
    });

    expect(() => {
      clearToolCardImageCache();
    }).not.toThrow();
    expect(expoFileSystemMock.directoryDelete).not.toHaveBeenCalled();
  });
});

describe('cacheToolAttachment probe scheduling', () => {
  it('defers filesystem probes off the caller turn while publishing pending state', async () => {
    cacheToolAttachment('part-deferred', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
    });

    expect(isToolCardImagePending('part-deferred')).toBe(true);
    expect(expoFileSystemMock.Directory).not.toHaveBeenCalled();
    expect(expoFileSystemMock.directoryCreate).not.toHaveBeenCalled();
    expect(expoFileSystemMock.File).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-deferred')).toBe(
        'file:///cache/tool-card-images/part-deferred.png'
      );
    });
    expect(isToolCardImagePending('part-deferred')).toBe(false);
  });

  it('probes at most eight queued attachments per event-loop turn', async () => {
    const total = 17;
    for (let index = 0; index < total; index += 1) {
      cacheToolAttachment(`part-burst-${index}`, {
        mime: 'image/png',
        dataUrl: 'data:image/png;base64,AAA',
      });
    }
    expect(expoFileSystemMock.File).not.toHaveBeenCalled();

    await nextEventLoopTurn();

    const firstTurn = finalInstances().length;
    expect(firstTurn).toBeGreaterThan(0);
    expect(firstTurn).toBeLessThanOrEqual(8);
    await expectBoundedProbeTurns(total);

    expect(finalInstances()).toHaveLength(total);
    expect(getToolCardImageUri(`part-burst-${total - 1}`)).toBe(
      `file:///cache/tool-card-images/part-burst-${total - 1}.png`
    );
  });

  it('latches only the failing part when directory preparation throws', async () => {
    expoFileSystemMock.directoryCreate.mockImplementationOnce(() => {
      throw new Error('disk unavailable');
    });

    cacheToolAttachment('part-dir-fail', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
    });
    cacheToolAttachment('part-dir-ok', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,BBB',
    });

    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-dir-ok')).toBe(
        'file:///cache/tool-card-images/part-dir-ok.png'
      );
    });
    expect(getToolCardImageUri('part-dir-fail')).toBeUndefined();
    expect(isToolCardImagePending('part-dir-fail')).toBe(false);
    expect(isToolCardImagePending('part-dir-ok')).toBe(false);
    expect(expoFileSystemMock.directoryCreate).toHaveBeenCalledTimes(2);
  });

  it('bounds probes per turn after a multi-chunk leftover scan settles', async () => {
    const leftover = Object.create(expoFileSystemMock.File.prototype as object) as object;
    Object.defineProperty(leftover, 'size', { value: 1024 });
    expoFileSystemMock.directoryList.mockReturnValueOnce(
      Array.from({ length: 130 }, () => leftover)
    );

    const total = 10;
    for (let index = 0; index < total; index += 1) {
      cacheToolAttachment(`part-scan-${index}`, {
        mime: 'image/png',
        dataUrl: 'data:image/png;base64,AAA',
      });
    }

    await expectBoundedProbeTurns(total);

    expect(finalInstances()).toHaveLength(total);
    expect(getToolCardImageUri(`part-scan-${total - 1}`)).toBe(
      `file:///cache/tool-card-images/part-scan-${total - 1}.png`
    );
  });

  it('latches only the failing part and keeps draining the rest of the queue', async () => {
    mockTempWrite(() => Promise.reject(new Error('disk full')));

    cacheToolAttachment('part-fail-one', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
    });
    cacheToolAttachment('part-ok-one', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,BBB',
    });
    await drainCacheWrites();

    expect(getToolCardImageUri('part-fail-one')).toBeUndefined();
    expect(isToolCardImagePending('part-fail-one')).toBe(false);
    expect(getToolCardImageUri('part-ok-one')).toBe(
      'file:///cache/tool-card-images/part-ok-one.png'
    );
    expect(isToolCardImagePending('part-ok-one')).toBe(false);

    cacheToolAttachment('part-fail-one', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
    });
    await drainCacheWrites();
    expect(finalInstances()).toHaveLength(2);
  });

  it('drops stale queued probes on clear without touching the filesystem', async () => {
    for (let index = 0; index < 10; index += 1) {
      cacheToolAttachment(`part-stale-${index}`, {
        mime: 'image/png',
        dataUrl: 'data:image/png;base64,AAA',
      });
    }

    clearToolCardImageCache();
    await drainCacheWrites();

    expect(expoFileSystemMock.directoryCreate).not.toHaveBeenCalled();
    expect(expoFileSystemMock.File).not.toHaveBeenCalled();
    expect(getToolCardImageUri('part-stale-0')).toBeUndefined();
    expect(isToolCardImagePending('part-stale-0')).toBe(false);
  });
});

describe('cacheToolAttachment bounds', () => {
  it('writes nothing for an attachment past the size cap', async () => {
    const overCap = 'A'.repeat(Math.ceil((SHARE_DOWNLOAD_MAX_BYTES + 3) / 3) * 4);
    cacheToolAttachment('part-huge', {
      mime: 'image/png',
      dataUrl: `data:image/png;base64,${overCap}`,
    });
    await drainCacheWrites();

    expect(fileInstances).toEqual([]);
    expect(getToolCardImageUri('part-huge')).toBeUndefined();
    expect(isToolCardImagePending('part-huge')).toBe(false);

    // Nothing is remembered about it, so the part is not locked out.
    cacheToolAttachment('part-huge', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-huge')).toBeDefined();
    });
  });

  it('drops a leftover directory past the file-count cap before the first write', async () => {
    const leftover = Object.create(expoFileSystemMock.File.prototype as object) as object;
    Object.defineProperty(leftover, 'size', { value: 1 });
    expoFileSystemMock.directoryList.mockReturnValueOnce(
      Array.from({ length: MAX_CACHED_ATTACHMENTS + 1 }, () => leftover)
    );

    cacheToolAttachment('part-over-count', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
    });
    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-over-count')).toBeDefined();
    });

    expect(expoFileSystemMock.directoryDelete).toHaveBeenCalledTimes(1);
    expect(expoFileSystemMock.directoryDelete.mock.invocationCallOrder[0]).toBeLessThan(
      expoFileSystemMock.File.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
  });

  it('retains a leftover directory exactly at the file-count cap', async () => {
    const leftover = Object.create(expoFileSystemMock.File.prototype as object) as object;
    Object.defineProperty(leftover, 'size', { value: 1 });
    expoFileSystemMock.directoryList.mockReturnValueOnce(
      Array.from({ length: MAX_CACHED_ATTACHMENTS }, () => leftover)
    );

    cacheToolAttachment('part-at-count-cap', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
    });
    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-at-count-cap')).toBeDefined();
    });

    expect(expoFileSystemMock.directoryDelete).not.toHaveBeenCalled();
  });

  it('keeps the files of this process when a failed write opens the directory again', async () => {
    cacheToolAttachment('part-live', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-live')).toBeDefined();
    });
    mockTempWrite(() => Promise.reject(new Error('disk full')));
    cacheToolAttachment('part-bad', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await vi.waitFor(() => {
      expect(isToolCardImagePending('part-bad')).toBe(false);
    });
    const crowded = Object.create(expoFileSystemMock.File.prototype as object) as object;
    Object.defineProperty(crowded, 'size', { value: 201 * 1024 * 1024 });
    expoFileSystemMock.directoryList.mockReturnValueOnce([crowded]);

    cacheToolAttachment('part-next', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-next')).toBeDefined();
    });

    expect(expoFileSystemMock.directoryDelete).not.toHaveBeenCalled();
    expect(getToolCardImageUri('part-live')).toBeDefined();
  });

  it('drops the oldest file once the cache holds its maximum', async () => {
    for (let index = 0; index <= MAX_CACHED_ATTACHMENTS; index += 1) {
      cacheToolAttachment(`part-${index}`, {
        mime: 'image/png',
        dataUrl: 'data:image/png;base64,QUJD',
      });
    }

    await vi.waitFor(() => {
      expect(getToolCardImageUri(`part-${MAX_CACHED_ATTACHMENTS}`)).toBeDefined();
    });
    expect(getToolCardImageUri('part-0')).toBeUndefined();
    expect(finalInstanceFor('part-0.png')?.delete).toHaveBeenCalledOnce();
    expect(getToolCardImageUri('part-1')).toBeDefined();
  });
});

describe('cacheToolAttachment write lifetime', () => {
  it('reports pending before the write resolves and records the URI only afterwards', async () => {
    const write = Promise.withResolvers<undefined>();
    mockTempWrite(() => write.promise);

    cacheToolAttachment('part-slow', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });

    await drainCacheWrites();
    expect(getToolCardImageUri('part-slow')).toBeUndefined();
    expect(isToolCardImagePending('part-slow')).toBe(true);

    write.resolve(undefined);
    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-slow')).toBe('file:///cache/tool-card-images/part-slow.png');
    });
    expect(isToolCardImagePending('part-slow')).toBe(false);
  });

  it('does not publish a write that resolves after a sign-out reset', async () => {
    const write = Promise.withResolvers<undefined>();
    mockTempWrite(() => write.promise);

    cacheToolAttachment('part-late', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await drainCacheWrites();
    expect(isToolCardImagePending('part-late')).toBe(true);

    clearToolCardImageCache();
    write.resolve(undefined);
    await drainCacheWrites();

    expect(getToolCardImageUri('part-late')).toBeUndefined();
    expect(isToolCardImagePending('part-late')).toBe(false);
  });

  it('does not retry a failed create: the latch holds until the cache is cleared', async () => {
    expoFileSystemMock.directoryCreate.mockImplementationOnce(() => {
      throw new Error('disk unavailable');
    });

    cacheToolAttachment('part-retry', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await drainCacheWrites();
    expect(getToolCardImageUri('part-retry')).toBeUndefined();
    expect(isToolCardImagePending('part-retry')).toBe(false);

    // The immediate retry is a no-op now: the latched part performs no
    // file-system work, so the directory create runs exactly once until the
    // next clear.
    cacheToolAttachment('part-retry', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await drainCacheWrites();
    expect(expoFileSystemMock.directoryCreate).toHaveBeenCalledTimes(1);
    expect(getToolCardImageUri('part-retry')).toBeUndefined();

    clearToolCardImageCache();
    cacheToolAttachment('part-retry', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-retry')).toBe(
        'file:///cache/tool-card-images/part-retry.png'
      );
    });
    // One create from the first attempt and one from the post-clear attempt.
    expect(expoFileSystemMock.directoryCreate).toHaveBeenCalledTimes(2);
  });

  it('interrupted write leaves no final file, publishes no URI, and latches the part', async () => {
    // The write "rejects midway": the failing instance is the temp sibling, the
    // second construction after the final-name exists check.
    mockTempWrite(() => Promise.reject(new Error('interrupted')));

    cacheToolAttachment('part-partial', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
    });
    await drainCacheWrites();

    // The temp sibling was deleted best-effort and nothing exists under the
    // final name: only the temp instance and its delete exist.
    expect(tempInstanceFor('part-partial.png')?.delete).toHaveBeenCalledTimes(1);
    expect(finalInstanceFor('part-partial.png')).toBeDefined();
    expect(tempInstanceFor('part-partial.png')?.move).not.toHaveBeenCalled();
    expect(finalInstanceFor('part-partial.png')?.written).toBeUndefined();
    expect(getToolCardImageUri('part-partial')).toBeUndefined();

    // The latch means a later pass performs no file-system work at all.
    cacheToolAttachment('part-partial', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
    });
    await drainCacheWrites();
    expect(finalInstances()).toHaveLength(1);
    expect(tempInstanceFor('part-partial.png')?.delete).toHaveBeenCalledTimes(1);
    expect(getToolCardImageUri('part-partial')).toBeUndefined();
  });

  it('a write resolving after a clear publishes nothing in the new generation', async () => {
    const write = Promise.withResolvers<undefined>();
    mockTempWrite(() => write.promise);

    cacheToolAttachment('part-stale', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await drainCacheWrites();
    expect(isToolCardImagePending('part-stale')).toBe(true);

    clearToolCardImageCache();
    write.resolve(undefined);
    await drainCacheWrites();

    // The rekeyed attempt owns nothing anymore: no pending or dedupe mark, no
    // latch, no URI, and no wake of its subscribers. It still cleans up its own
    // temp sibling, which belongs to this attempt alone.
    expect(getToolCardImageUri('part-stale')).toBeUndefined();
    expect(isToolCardImagePending('part-stale')).toBe(false);
    expect(finalInstances()).toHaveLength(1);
    expect(tempInstanceFor('part-stale.png')?.move).not.toHaveBeenCalled();
    expect(tempInstanceFor('part-stale.png')?.delete).toHaveBeenCalledTimes(1);

    // In the new generation, the same part id proceeds normally: its own File
    // is constructed, the write runs, and the URI publishes.
    cacheToolAttachment('part-stale', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-stale')).toBe(
        'file:///cache/tool-card-images/part-stale.png'
      );
    });
    expect(isToolCardImagePending('part-stale')).toBe(false);
    expect(finalInstances()).toHaveLength(2);
    expect(tempInstanceFor('part-stale.png')?.written).toEqual({
      content: 'AAA',
      encoding: 'base64',
    });
  });

  it('recreates the cache directory after a failed write dropped the stale handle', async () => {
    cacheToolAttachment('part-first', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-first')).toBe(
        'file:///cache/tool-card-images/part-first.png'
      );
    });
    // The successful attempt memoized the directory handle: one construction,
    // one create.
    expect(expoFileSystemMock.Directory).toHaveBeenCalledTimes(1);
    expect(expoFileSystemMock.directoryCreate).toHaveBeenCalledTimes(1);

    // The directory is gone by the time the second part writes; the failed
    // attempt drops the handle it was holding.
    mockTempWrite(() => Promise.reject(new Error('directory gone')));
    cacheToolAttachment('part-second', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
    });
    await drainCacheWrites();
    expect(getToolCardImageUri('part-second')).toBeUndefined();
    expect(isToolCardImagePending('part-second')).toBe(false);

    // A third part recreates the directory instead of reusing the stale handle,
    // and publishes; the second part's latch covers only its own part id.
    cacheToolAttachment('part-third', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-third')).toBe(
        'file:///cache/tool-card-images/part-third.png'
      );
    });
    expect(expoFileSystemMock.Directory).toHaveBeenCalledTimes(2);
    expect(expoFileSystemMock.directoryCreate).toHaveBeenCalledTimes(2);
    expect(isToolCardImagePending('part-third')).toBe(false);
  });

  it('cleans up the temp file when the write fails', async () => {
    mockTempWrite(() => Promise.reject(new Error('disk full')));

    cacheToolAttachment('part-cleanup', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAA',
    });
    await drainCacheWrites();

    const temp = tempInstanceFor('part-cleanup.png');
    expect(temp).toBeDefined();
    expect(temp?.delete).toHaveBeenCalledTimes(1);
    expect(temp?.filename).toMatch(/^part-cleanup\.png\.tmp-\d+$/);
  });

  it('rewrites a truncated file that exists under the final name', async () => {
    // 'QUJDRA==' decodes to the 4 bytes 'ABCD'; the seeded instance holds only
    // 2 bytes, as an interrupted legacy write would leave. The write path runs:
    // a temp sibling carries the payload and moves onto the truncated file.
    const defaultFactory = expoFileSystemMock.File.getMockImplementation();
    expoFileSystemMock.File.mockImplementationOnce(function FileTruncated(
      directory: { name?: string },
      filename: string
    ) {
      // Mutate the recorded instance so the array copy matches what the cache
      // observed; a spread copy would leave `fileInstances` describing an
      // absent zero-byte file.
      const instance = defaultFactory?.(directory, filename) as FileInstance;
      instance.exists = true;
      instance.size = 2;
      return instance;
    });

    cacheToolAttachment('part-truncated', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,QUJDRA==',
    });

    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-truncated')).toBe(
        'file:///cache/tool-card-images/part-truncated.png'
      );
    });

    // The write path ran against a fresh temp sibling and moved it over the
    // truncated file instead of publishing the truncated body.
    const temp = tempInstanceFor('part-truncated.png');
    expect(temp).toBeDefined();
    expect(temp?.written).toEqual({ content: 'QUJDRA==', encoding: 'base64' });
    expect(temp?.move).toHaveBeenCalledTimes(1);
    expect(finalInstanceFor('part-truncated.png')?.written).toBeUndefined();
    expect(finalInstances()).toHaveLength(1);
    expect(isToolCardImagePending('part-truncated')).toBe(false);
  });

  it('does not rewrite a file whose size already matches the decoded payload', async () => {
    // 'QUJDRA==' decodes to 4 bytes; the seeded instance holds exactly that.
    const defaultFactory = expoFileSystemMock.File.getMockImplementation();
    expoFileSystemMock.File.mockImplementationOnce(function FileComplete(
      directory: { name?: string },
      filename: string
    ) {
      // Mutate the recorded instance, matching what the cache observed.
      const instance = defaultFactory?.(directory, filename) as FileInstance;
      instance.exists = true;
      instance.size = 4;
      return instance;
    });

    cacheToolAttachment('part-complete', {
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,QUJDRA==',
    });
    await drainCacheWrites();

    expect(getToolCardImageUri('part-complete')).toBe(
      'file:///cache/tool-card-images/part-complete.png'
    );
    expect(tempInstanceFor('part-complete.png')).toBeUndefined();
    expect(finalInstanceFor('part-complete.png')?.written).toBeUndefined();
    expect(finalInstances()).toHaveLength(1);
    expect(isToolCardImagePending('part-complete')).toBe(false);
  });
});

describe('useToolCardImageUri', () => {
  it('wakes only the subscribers of the part whose URI was recorded', async () => {
    const rendersA = vi.fn<() => void>();
    const rendersB = vi.fn<() => void>();
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    await act(async () => {
      await Promise.resolve();
      ref.current = TestRenderer.create(
        createElement(
          'View',
          null,
          createElement(UriProbe, { partId: 'part-a', onRender: rendersA }),
          createElement(UriProbe, { partId: 'part-b', onRender: rendersB })
        )
      );
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }
    expect(rendersA).toHaveBeenCalledTimes(1);
    expect(rendersB).toHaveBeenCalledTimes(1);

    cacheToolAttachment('part-a', { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA' });
    await vi.waitFor(() => {
      expect(getToolCardImageUri('part-a')).toBe('file:///cache/tool-card-images/part-a.png');
    });
    await drainCacheWrites();

    // part-a re-renders for its pending state and again for its recorded URI;
    // part-b's subscriber is never woken.
    expect(rendersA.mock.calls.length).toBeGreaterThan(1);
    expect(rendersB).toHaveBeenCalledTimes(1);
    expect(getToolCardImageUri('part-b')).toBeUndefined();

    renderer.unmount();
  });
});

function UriProbe({ partId, onRender }: { partId: string; onRender: () => void }) {
  const uri = useToolCardImageUri(partId);
  onRender();
  return createElement('Text', null, uri ?? 'none');
}
