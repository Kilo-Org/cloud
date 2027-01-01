import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetTempFileRegistryForTests,
  flushTempFileRegistry,
  isTempFileRegistered,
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
  const write = vi.fn((uri: string, content: string) => {
    fileStore.set(uri, content);
    return Promise.resolve();
  });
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
      write(content: string) {
        return write(uri, content);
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
    write,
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

/** Flush the microtask-coalesced async registry writes. */
async function drainRegistryWrites(): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  fileStore.clear();
  __resetTempFileRegistryForTests();
});

describe('registerTempFile', () => {
  it('persists the uri with a createdAt timestamp', async () => {
    registerTempFile('file:///cache/a.txt');
    await drainRegistryWrites();

    const registry = readRegistry();
    expect(registry).toHaveLength(1);
    expect(registry[0]?.uri).toBe('file:///cache/a.txt');
    expect(registry[0]?.createdAt).toBeTypeOf('number');
  });

  it('reports registered uris until the reaper drops them', () => {
    expect(isTempFileRegistered('file:///cache/a.txt')).toBe(false);
    registerTempFile('file:///cache/a.txt');
    expect(isTempFileRegistered('file:///cache/a.txt')).toBe(true);

    reapTempFiles({ all: true });

    expect(isTempFileRegistered('file:///cache/a.txt')).toBe(false);
  });

  it('is idempotent per uri', async () => {
    registerTempFile('file:///cache/dup.txt');
    registerTempFile('file:///cache/dup.txt');
    await drainRegistryWrites();

    expect(readRegistry()).toHaveLength(1);
  });

  it('refreshes createdAt when the same uri is rewritten', async () => {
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
    await drainRegistryWrites();

    expect(fileStore.has('file:///cache/dup.txt')).toBe(true);
    expect(readRegistry()).toHaveLength(1);
  });

  it('coalesces a synchronous burst into one async write', async () => {
    registerTempFile('file:///cache/a.txt');
    registerTempFile('file:///cache/b.txt');
    registerTempFiles(['file:///cache/c.txt', 'file:///cache/a.txt']);
    registerTempFile('file:///cache/d.txt');

    expect(expoFileSystemMock.write).not.toHaveBeenCalled();
    await drainRegistryWrites();

    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(1);
    expect(readRegistry().map(entry => entry.uri)).toEqual([
      'file:///cache/a.txt',
      'file:///cache/b.txt',
      'file:///cache/c.txt',
      'file:///cache/d.txt',
    ]);
  });

  it('schedules one follow-up flush for mutations during an in-flight write', async () => {
    const deferred: { resolve?: () => void } = {};
    expoFileSystemMock.write.mockImplementationOnce((uri: string, content: string) => {
      fileStore.set(uri, content);
      return new Promise<void>(resolve => {
        deferred.resolve = resolve;
      });
    });

    registerTempFile('file:///cache/a.txt');
    await drainRegistryWrites();
    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(1);

    registerTempFile('file:///cache/b.txt');
    registerTempFile('file:///cache/c.txt');
    await drainRegistryWrites();
    // Still serialized behind the in-flight write.
    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(1);

    deferred.resolve?.();
    await drainRegistryWrites();

    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(2);
    expect(readRegistry().map(entry => entry.uri)).toEqual([
      'file:///cache/a.txt',
      'file:///cache/b.txt',
      'file:///cache/c.txt',
    ]);
  });

  it('flushes pending mutations synchronously while a write is in flight', async () => {
    const deferred: { resolve?: () => void } = {};
    expoFileSystemMock.write.mockImplementationOnce(
      (uri: string, content: string) =>
        new Promise<void>(resolve => {
          deferred.resolve = () => {
            fileStore.set(uri, content);
            resolve();
          };
        })
    );

    registerTempFile('file:///cache/a.txt');
    await drainRegistryWrites();
    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(1);

    registerTempFile('file:///cache/b.txt');
    flushTempFileRegistry();

    expect(expoFileSystemMock.writeSync).toHaveBeenCalledTimes(1);
    expect(readRegistry().map(entry => entry.uri)).toEqual([
      'file:///cache/a.txt',
      'file:///cache/b.txt',
    ]);

    // The older in-flight write settles late with only `a.txt`; the newer
    // snapshot must remain on disk.
    deferred.resolve?.();
    await drainRegistryWrites();

    expect(readRegistry().map(entry => entry.uri)).toEqual([
      'file:///cache/a.txt',
      'file:///cache/b.txt',
    ]);
    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(1);
  });

  it('retries the latest snapshot when the synchronous restore fails after an in-flight write', async () => {
    const deferred: { resolve?: () => void } = {};
    expoFileSystemMock.write.mockImplementationOnce(
      (uri: string, content: string) =>
        new Promise<void>(resolve => {
          deferred.resolve = () => {
            fileStore.set(uri, content);
            resolve();
          };
        })
    );

    registerTempFile('file:///cache/a.txt');
    await drainRegistryWrites();
    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(1);

    registerTempFile('file:///cache/b.txt');
    flushTempFileRegistry();
    expect(expoFileSystemMock.writeSync).toHaveBeenCalledTimes(1);

    expoFileSystemMock.writeSync.mockImplementationOnce(() => {
      throw new Error('disk full');
    });

    // The stale in-flight payload overwrites disk and the synchronous restore
    // fails; a follow-up async flush must still publish the newer snapshot.
    deferred.resolve?.();
    await drainRegistryWrites();

    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(2);
    expect(readRegistry().map(entry => entry.uri)).toEqual([
      'file:///cache/a.txt',
      'file:///cache/b.txt',
    ]);
  });

  it('commits a reaped-all registry synchronously while a write is in flight', async () => {
    const deferred: { resolve?: () => void } = {};
    expoFileSystemMock.write.mockImplementationOnce(
      (uri: string, content: string) =>
        new Promise<void>(resolve => {
          deferred.resolve = () => {
            fileStore.set(uri, content);
            resolve();
          };
        })
    );

    registerTempFile('file:///cache/a.txt');
    await drainRegistryWrites();
    fileStore.set('file:///cache/a.txt', 'a');

    reapTempFiles({ all: true });

    expect(fileStore.has('file:///cache/a.txt')).toBe(false);
    expect(readRegistry()).toEqual([]);

    deferred.resolve?.();
    await drainRegistryWrites();

    expect(readRegistry()).toEqual([]);
  });

  it('swallows rejected writes and keeps the in-memory registry authoritative', async () => {
    expoFileSystemMock.write.mockImplementationOnce(() => Promise.reject(new Error('disk full')));

    registerTempFile('file:///cache/a.txt');
    await drainRegistryWrites();
    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(1);

    registerTempFile('file:///cache/b.txt');
    await drainRegistryWrites();

    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(2);
    expect(readRegistry().map(entry => entry.uri)).toEqual([
      'file:///cache/a.txt',
      'file:///cache/b.txt',
    ]);
  });

  it('flushes a deferred registration synchronously for backgrounding', async () => {
    registerTempFile('file:///cache/a.txt');

    expect(expoFileSystemMock.write).not.toHaveBeenCalled();
    expect(expoFileSystemMock.writeSync).not.toHaveBeenCalled();

    flushTempFileRegistry();

    expect(expoFileSystemMock.writeSync).toHaveBeenCalledTimes(1);
    expect(readRegistry().map(entry => entry.uri)).toEqual(['file:///cache/a.txt']);

    await drainRegistryWrites();
    expect(expoFileSystemMock.write).not.toHaveBeenCalled();
  });

  it('does not flush an already-persisted registry', async () => {
    registerTempFile('file:///cache/a.txt');
    await drainRegistryWrites();
    expoFileSystemMock.writeSync.mockClear();

    flushTempFileRegistry();

    expect(expoFileSystemMock.writeSync).not.toHaveBeenCalled();
  });

  it('ignores pending flushes from before a test reset', async () => {
    registerTempFile('file:///cache/stale.txt');
    __resetTempFileRegistryForTests();
    await drainRegistryWrites();

    expect(expoFileSystemMock.write).not.toHaveBeenCalled();

    registerTempFile('file:///cache/fresh.txt');
    await drainRegistryWrites();

    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(1);
    expect(readRegistry().map(entry => entry.uri)).toEqual(['file:///cache/fresh.txt']);
  });
});

describe('replaceTempFile', () => {
  it('updates the entry in place when only the previous uri is tracked', async () => {
    const stale = Date.now() - TEMP_FILE_TTL_MS - 1;
    fileStore.set(
      REGISTRY_URI,
      JSON.stringify([{ uri: 'file:///cache/a.part-1', createdAt: stale }])
    );

    replaceTempFile('file:///cache/a.part-1', 'file:///cache/a.pdf');
    await drainRegistryWrites();

    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(1);
    const registry = readRegistry();
    expect(registry).toHaveLength(1);
    expect(registry[0]?.uri).toBe('file:///cache/a.pdf');
    expect(registry[0]?.createdAt).toBeGreaterThan(stale);
  });

  it('removes the previous uri and refreshes the next when both are tracked', async () => {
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
    await drainRegistryWrites();

    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(1);
    const registry = readRegistry();
    expect(registry).toHaveLength(1);
    expect(registry[0]?.uri).toBe('file:///cache/a.pdf');
    expect(registry[0]?.createdAt).toBeGreaterThan(stale);
  });

  it('appends the next uri when neither is tracked', async () => {
    replaceTempFile('file:///cache/a.part-1', 'file:///cache/a.pdf');
    await drainRegistryWrites();

    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(1);
    expect(readRegistry()).toHaveLength(1);
    expect(readRegistry()[0]?.uri).toBe('file:///cache/a.pdf');
  });

  it('refreshes the next uri when only it is tracked', async () => {
    const stale = Date.now() - TEMP_FILE_TTL_MS - 1;
    fileStore.set(REGISTRY_URI, JSON.stringify([{ uri: 'file:///cache/a.pdf', createdAt: stale }]));

    replaceTempFile('file:///cache/a.part-1', 'file:///cache/a.pdf');
    await drainRegistryWrites();

    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(1);
    const registry = readRegistry();
    expect(registry).toHaveLength(1);
    expect(registry[0]?.uri).toBe('file:///cache/a.pdf');
    expect(registry[0]?.createdAt).toBeGreaterThan(stale);
  });

  it('refreshes createdAt without duplicating when both uris are the same', async () => {
    const stale = Date.now() - TEMP_FILE_TTL_MS - 1;
    fileStore.set(REGISTRY_URI, JSON.stringify([{ uri: 'file:///cache/a.pdf', createdAt: stale }]));

    replaceTempFile('file:///cache/a.pdf', 'file:///cache/a.pdf');
    await drainRegistryWrites();

    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(1);
    const registry = readRegistry();
    expect(registry).toHaveLength(1);
    expect(registry[0]?.uri).toBe('file:///cache/a.pdf');
    expect(registry[0]?.createdAt).toBeGreaterThan(stale);
  });
});

describe('registerTempFiles', () => {
  it('merges a multi-uri batch with one registry write', async () => {
    const stale = Date.now() - TEMP_FILE_TTL_MS - 1;
    fileStore.set(REGISTRY_URI, JSON.stringify([{ uri: 'file:///cache/a.txt', createdAt: stale }]));

    registerTempFiles([
      'file:///cache/a.txt',
      'file:///cache/b.txt',
      'file:///cache/b.txt',
      'file:///cache/c.txt',
    ]);
    await drainRegistryWrites();

    expect(expoFileSystemMock.write).toHaveBeenCalledTimes(1);
    const registry = readRegistry();
    expect(registry.map(entry => entry.uri)).toEqual([
      'file:///cache/a.txt',
      'file:///cache/b.txt',
      'file:///cache/c.txt',
    ]);
    expect(registry[0]?.createdAt).toBeGreaterThan(stale);
  });

  it('does no disk reads or writes for an empty batch', async () => {
    fileStore.set(
      REGISTRY_URI,
      JSON.stringify([{ uri: 'file:///cache/a.txt', createdAt: Date.now() }])
    );

    registerTempFiles([]);
    await drainRegistryWrites();

    expect(expoFileSystemMock.File).not.toHaveBeenCalled();
    expect(expoFileSystemMock.write).not.toHaveBeenCalled();
  });
});

describe('reapTempFiles', () => {
  it('deletes every registered file when all is true and clears the list', async () => {
    registerTempFile('file:///cache/a.txt');
    registerTempFile('file:///cache/b.txt');
    fileStore.set('file:///cache/a.txt', 'a');
    fileStore.set('file:///cache/b.txt', 'b');

    reapTempFiles({ all: true });
    await drainRegistryWrites();

    expect(fileStore.has('file:///cache/a.txt')).toBe(false);
    expect(fileStore.has('file:///cache/b.txt')).toBe(false);
    expect(readRegistry()).toEqual([]);
  });

  it('persists the cleared registry synchronously on reap all', () => {
    registerTempFile('file:///cache/a.txt');
    fileStore.set('file:///cache/a.txt', 'a');

    reapTempFiles({ all: true });

    expect(expoFileSystemMock.writeSync).toHaveBeenCalledTimes(1);
    expect(readRegistry()).toEqual([]);
  });

  it('deletes files older than the TTL and keeps fresh ones', async () => {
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
    await drainRegistryWrites();

    expect(fileStore.has('file:///cache/old.txt')).toBe(false);
    expect(fileStore.has('file:///cache/fresh.txt')).toBe(true);
    expect(readRegistry()).toEqual([{ uri: 'file:///cache/fresh.txt', createdAt: now }]);
  });

  it('leaves the registry file untouched when nothing expired', async () => {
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
    await drainRegistryWrites();

    expect(expoFileSystemMock.write).not.toHaveBeenCalled();
    expect(fileStore.get(REGISTRY_URI)).toBe(seeded);
    expect(fileStore.has('file:///cache/fresh.txt')).toBe(true);
  });

  it('does not throw when a registered file is already missing', async () => {
    registerTempFile('file:///cache/gone.txt');
    // The file is never written, so it is missing at reap time.

    expect(() => {
      reapTempFiles({ all: true });
    }).not.toThrow();
    await drainRegistryWrites();
    expect(readRegistry()).toEqual([]);
  });

  it('notifies observers when a reaped or re-keyed uri disappears', async () => {
    const seen: string[] = [];
    const unsubscribe = observeTempFileDeletion(uri => {
      seen.push(uri);
    });
    try {
      registerTempFile('file:///cache/reaped.txt');
      fileStore.set('file:///cache/reaped.txt', 'reaped');
      reapTempFiles({ all: true });
      replaceTempFile('file:///cache/attempt.part-1', 'file:///cache/final.pdf');
      await drainRegistryWrites();

      expect(seen).toEqual(['file:///cache/reaped.txt', 'file:///cache/attempt.part-1']);
    } finally {
      unsubscribe();
    }
  });
});
