import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetTempFileRegistryForTests,
  observeTempFileDeletion,
  reapTempFiles,
  registerTempFile,
  registerTempFiles,
  replaceTempFile,
  TEMP_FILE_TTL_MS,
} from '@/lib/temp-file-registry';

const REGISTRY_URI = 'file:///cache/temp-file-registry.json';

/** In-memory filesystem for the test: uri → file content. */
const fileStore = new Map<string, string>();

const expoFileSystemMock = vi.hoisted(() => {
  const writeSync = vi.fn((uri: string, content: string) => {
    fileStore.set(uri, content);
  });
  const File = vi.fn(function FileMock(_base: unknown, ...rest: unknown[]) {
    const uri =
      rest.length > 0 ? `${(_base as { uri: string }).uri}/${String(rest[0])}` : String(_base);
    return {
      uri,
      get exists() {
        return fileStore.has(uri);
      },
      writeSync(content: string) {
        writeSync(uri, content);
      },
      textSync() {
        return fileStore.get(uri) ?? '';
      },
      delete() {
        fileStore.delete(uri);
      },
    };
  });
  return {
    File,
    writeSync,
    Paths: { cache: { uri: 'file:///cache' } },
  };
});

vi.mock('expo-file-system', () => ({
  File: expoFileSystemMock.File,
  Paths: expoFileSystemMock.Paths,
}));

function readRegistry(): { uri: string; createdAt: number }[] {
  return JSON.parse(fileStore.get(REGISTRY_URI) ?? '[]') as { uri: string; createdAt: number }[];
}

beforeEach(() => {
  vi.clearAllMocks();
  fileStore.clear();
  __resetTempFileRegistryForTests();
});

describe('registerTempFile', () => {
  it('persists the uri with a createdAt timestamp', () => {
    registerTempFile('file:///cache/a.txt');

    const registry = readRegistry();
    expect(registry).toHaveLength(1);
    expect(registry[0]?.uri).toBe('file:///cache/a.txt');
    expect(registry[0]?.createdAt).toBeTypeOf('number');
  });

  it('is idempotent per uri', () => {
    registerTempFile('file:///cache/dup.txt');
    registerTempFile('file:///cache/dup.txt');

    expect(readRegistry()).toHaveLength(1);
  });

  it('refreshes createdAt when the same uri is rewritten', () => {
    // A download reuses a deterministic cache filename, so re-sharing the same
    // file overwrites this uri. The TTL must run from the newest write, or the
    // next reap deletes a copy the receiving app is still reading.
    const stale = Date.now() - TEMP_FILE_TTL_MS - 1;
    fileStore.set(
      REGISTRY_URI,
      JSON.stringify([{ uri: 'file:///cache/dup.txt', createdAt: stale }])
    );
    fileStore.set('file:///cache/dup.txt', 'fresh copy');

    registerTempFile('file:///cache/dup.txt');
    reapTempFiles();

    expect(fileStore.has('file:///cache/dup.txt')).toBe(true);
    expect(readRegistry()).toHaveLength(1);
  });
});

describe('replaceTempFile', () => {
  it('updates the entry in place when only the previous uri is tracked', () => {
    const stale = Date.now() - TEMP_FILE_TTL_MS - 1;
    fileStore.set(
      REGISTRY_URI,
      JSON.stringify([{ uri: 'file:///cache/a.part-1', createdAt: stale }])
    );

    replaceTempFile('file:///cache/a.part-1', 'file:///cache/a.pdf');

    expect(expoFileSystemMock.writeSync).toHaveBeenCalledTimes(1);
    const registry = readRegistry();
    expect(registry).toHaveLength(1);
    expect(registry[0]?.uri).toBe('file:///cache/a.pdf');
    expect(registry[0]?.createdAt).toBeGreaterThan(stale);
  });

  it('removes the previous uri and refreshes the next when both are tracked', () => {
    const now = Date.now();
    const stale = now - TEMP_FILE_TTL_MS;
    fileStore.set(
      REGISTRY_URI,
      JSON.stringify([
        { uri: 'file:///cache/a.part-1', createdAt: stale },
        { uri: 'file:///cache/a.pdf', createdAt: stale },
      ])
    );

    replaceTempFile('file:///cache/a.part-1', 'file:///cache/a.pdf');

    expect(expoFileSystemMock.writeSync).toHaveBeenCalledTimes(1);
    const registry = readRegistry();
    expect(registry).toHaveLength(1);
    expect(registry[0]?.uri).toBe('file:///cache/a.pdf');
    expect(registry[0]?.createdAt).toBeGreaterThan(stale);
  });

  it('appends the next uri when neither is tracked', () => {
    replaceTempFile('file:///cache/a.part-1', 'file:///cache/a.pdf');

    expect(expoFileSystemMock.writeSync).toHaveBeenCalledTimes(1);
    expect(readRegistry()).toHaveLength(1);
    expect(readRegistry()[0]?.uri).toBe('file:///cache/a.pdf');
  });

  it('refreshes the next uri when only it is tracked', () => {
    const stale = Date.now() - TEMP_FILE_TTL_MS - 1;
    fileStore.set(REGISTRY_URI, JSON.stringify([{ uri: 'file:///cache/a.pdf', createdAt: stale }]));

    replaceTempFile('file:///cache/a.part-1', 'file:///cache/a.pdf');

    expect(expoFileSystemMock.writeSync).toHaveBeenCalledTimes(1);
    const registry = readRegistry();
    expect(registry).toHaveLength(1);
    expect(registry[0]?.uri).toBe('file:///cache/a.pdf');
    expect(registry[0]?.createdAt).toBeGreaterThan(stale);
  });

  it('refreshes createdAt without duplicating when both uris are the same', () => {
    const stale = Date.now() - TEMP_FILE_TTL_MS - 1;
    fileStore.set(REGISTRY_URI, JSON.stringify([{ uri: 'file:///cache/a.pdf', createdAt: stale }]));

    replaceTempFile('file:///cache/a.pdf', 'file:///cache/a.pdf');

    expect(expoFileSystemMock.writeSync).toHaveBeenCalledTimes(1);
    const registry = readRegistry();
    expect(registry).toHaveLength(1);
    expect(registry[0]?.uri).toBe('file:///cache/a.pdf');
    expect(registry[0]?.createdAt).toBeGreaterThan(stale);
  });
});

describe('registerTempFiles', () => {
  it('merges a multi-uri batch with one registry write', () => {
    const stale = Date.now() - TEMP_FILE_TTL_MS - 1;
    fileStore.set(REGISTRY_URI, JSON.stringify([{ uri: 'file:///cache/a.txt', createdAt: stale }]));

    registerTempFiles([
      'file:///cache/a.txt',
      'file:///cache/b.txt',
      'file:///cache/b.txt',
      'file:///cache/c.txt',
    ]);

    expect(expoFileSystemMock.writeSync).toHaveBeenCalledTimes(1);
    const registry = readRegistry();
    expect(registry.map(entry => entry.uri)).toEqual([
      'file:///cache/a.txt',
      'file:///cache/b.txt',
      'file:///cache/c.txt',
    ]);
    expect(registry[0]?.createdAt).toBeGreaterThan(stale);
  });

  it('does no disk reads or writes for an empty batch', () => {
    fileStore.set(
      REGISTRY_URI,
      JSON.stringify([{ uri: 'file:///cache/a.txt', createdAt: Date.now() }])
    );

    registerTempFiles([]);

    expect(expoFileSystemMock.File).not.toHaveBeenCalled();
    expect(expoFileSystemMock.writeSync).not.toHaveBeenCalled();
  });
});

describe('reapTempFiles', () => {
  it('deletes every registered file when all is true and clears the list', () => {
    registerTempFile('file:///cache/a.txt');
    registerTempFile('file:///cache/b.txt');
    fileStore.set('file:///cache/a.txt', 'a');
    fileStore.set('file:///cache/b.txt', 'b');

    reapTempFiles({ all: true });

    expect(fileStore.has('file:///cache/a.txt')).toBe(false);
    expect(fileStore.has('file:///cache/b.txt')).toBe(false);
    expect(readRegistry()).toEqual([]);
  });

  it('deletes files older than the TTL and keeps fresh ones', () => {
    const now = Date.now();
    fileStore.set(
      REGISTRY_URI,
      JSON.stringify([
        { uri: 'file:///cache/old.txt', createdAt: now - TEMP_FILE_TTL_MS - 1 },
        { uri: 'file:///cache/fresh.txt', createdAt: now },
      ])
    );
    fileStore.set('file:///cache/old.txt', 'old');
    fileStore.set('file:///cache/fresh.txt', 'fresh');

    reapTempFiles();

    expect(fileStore.has('file:///cache/old.txt')).toBe(false);
    expect(fileStore.has('file:///cache/fresh.txt')).toBe(true);
    expect(readRegistry()).toEqual([{ uri: 'file:///cache/fresh.txt', createdAt: now }]);
  });

  it('leaves the registry file untouched when nothing expired', () => {
    // Every cold start and every foreground reaps. A rewrite with identical
    // content is a pointless synchronous write on the JS thread.
    const seeded = JSON.stringify(
      [{ uri: 'file:///cache/fresh.txt', createdAt: Date.now() }],
      null,
      2
    );
    fileStore.set(REGISTRY_URI, seeded);
    fileStore.set('file:///cache/fresh.txt', 'fresh');

    reapTempFiles();

    expect(fileStore.get(REGISTRY_URI)).toBe(seeded);
    expect(fileStore.has('file:///cache/fresh.txt')).toBe(true);
  });

  it('does not throw when a registered file is already missing', () => {
    registerTempFile('file:///cache/gone.txt');
    // The file is never written, so it is missing at reap time.

    expect(() => {
      reapTempFiles({ all: true });
    }).not.toThrow();
    expect(readRegistry()).toEqual([]);
  });

  it('notifies observers when a reaped or re-keyed uri disappears', () => {
    const seen: string[] = [];
    const unsubscribe = observeTempFileDeletion(uri => {
      seen.push(uri);
    });
    try {
      registerTempFile('file:///cache/reaped.txt');
      fileStore.set('file:///cache/reaped.txt', 'reaped');
      reapTempFiles({ all: true });
      replaceTempFile('file:///cache/attempt.part-1', 'file:///cache/final.pdf');

      expect(seen).toEqual(['file:///cache/reaped.txt', 'file:///cache/attempt.part-1']);
    } finally {
      unsubscribe();
    }
  });
});
