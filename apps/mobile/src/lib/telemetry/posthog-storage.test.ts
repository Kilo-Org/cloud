import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  posthogCustomStorage,
  purgePostHogPersistence,
  resetPostHogStorageForTests,
  sealPostHogStorage,
  unsealPostHogStorage,
} from './posthog-storage';

type MockFileOptions = {
  exists?: boolean;
  text?: string;
  textReject?: Error;
  textGate?: Promise<void>;
  writeReject?: Error;
  writeGate?: Promise<void>;
  deleteReject?: Error;
};

const CACHE = 'file:///cache';
const DOCUMENT = 'file:///document';
const EVENTS = '.posthog-rn.json';
const LOGS = '.posthog-rn-logs.json';
const DELETED_PATHS = [
  `${CACHE}/${EVENTS}`,
  `${DOCUMENT}/${EVENTS}`,
  `${CACHE}/${LOGS}`,
  `${DOCUMENT}/${LOGS}`,
];

const expoFileSystemMock = vi.hoisted(() => {
  // Distinct, non-empty payloads per PostHog file. A reader that returns the
  // wrong file, or invents a value, cannot match both payloads.
  const fileContents: Record<string, string> = {
    '.posthog-rn.json': '{"distinct_id":"anon-1"}',
    '.posthog-rn-logs.json': '[]',
  };

  const makeFileInstance = (name: string, opts: MockFileOptions = {}): MockFileInstance => {
    const writeReject = opts.writeReject;
    const deleteReject = opts.deleteReject;
    const instance: MockFileInstance = {
      exists: opts.exists ?? true,
      text: opts.textReject
        ? vi.fn().mockRejectedValue(opts.textReject)
        : vi.fn(async () => {
            if (opts.textGate) {
              await opts.textGate;
            }
            return opts.text ?? fileContents[name] ?? '';
          }),
      write: vi.fn(async (value: string) => {
        if (opts.writeGate) {
          await opts.writeGate;
        }
        if (writeReject) {
          throw writeReject;
        }
        instance.content = value;
      }),
      writeSync: vi.fn((value: string) => {
        instance.content = value;
      }),
      delete: deleteReject
        ? vi.fn(() => {
            throw deleteReject;
          })
        : vi.fn(),
    };
    return instance;
  };

  const makeFileMock = (opts?: MockFileOptions) =>
    vi.fn(function FileMock(_base: string, name: string) {
      return makeFileInstance(name, opts);
    });

  return {
    File: makeFileMock(),
    fileContents,
    makeFileMock,
    Paths: { cache: 'file:///cache', document: 'file:///document' },
  };
});

vi.mock('expo-file-system', () => ({
  File: expoFileSystemMock.File,
  Paths: expoFileSystemMock.Paths,
}));

type MockFileInstance = {
  readonly exists: boolean;
  text: ReturnType<typeof vi.fn>;
  content?: string;
  write: ReturnType<typeof vi.fn>;
  writeSync: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
};

function allFileInstances(): MockFileInstance[] {
  return expoFileSystemMock.File.mock.results.map(result => result.value as MockFileInstance);
}

function lastFileInstance(): MockFileInstance {
  const inst = allFileInstances().at(-1);
  if (!inst) {
    throw new Error('no File instance yet — call the operation before checking the instance');
  }
  return inst;
}

function createdFiles(): { base: string; name: string }[] {
  return (expoFileSystemMock.File.mock.calls as [string, string][]).map(([base, name]) => ({
    base,
    name,
  }));
}

function createdPaths(): string[] {
  return createdFiles().map(({ base, name }) => `${base}/${name}`);
}

function makeNextFile(opts?: MockFileOptions): void {
  expoFileSystemMock.File.mockImplementationOnce(expoFileSystemMock.makeFileMock(opts));
}

async function flushAsyncWork(): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
}

beforeEach(() => {
  resetPostHogStorageForTests();
  vi.clearAllMocks();
});

describe('posthogCustomStorage', () => {
  describe('getItem', () => {
    it.each([EVENTS, LOGS])('reads %s from Paths.cache', async name => {
      await posthogCustomStorage.getItem(name);
      expect(createdFiles()).toEqual([{ base: CACHE, name }]);
    });

    it('never uses Paths.document', async () => {
      await posthogCustomStorage.getItem(EVENTS);
      expect(createdFiles().every(file => file.base !== DOCUMENT)).toBe(true);
    });

    it('returns the content of the requested file', async () => {
      expect(await posthogCustomStorage.getItem(EVENTS)).toBe('{"distinct_id":"anon-1"}');
      expect(await posthogCustomStorage.getItem(LOGS)).toBe('[]');
    });

    it('returns null when the file does not exist or a read fails', async () => {
      makeNextFile({ exists: false });
      expect(await posthogCustomStorage.getItem(EVENTS)).toBeNull();
      makeNextFile({ textReject: new Error('disk full') });
      expect(await posthogCustomStorage.getItem(EVENTS)).toBeNull();
    });

    it('waits for an in-flight write for the key before reading', async () => {
      const gate = Promise.withResolvers<undefined>();
      makeNextFile({ writeGate: gate.promise });
      posthogCustomStorage.setItem(EVENTS, 'new');
      const read = posthogCustomStorage.getItem(EVENTS);
      await Promise.resolve();

      // Only the write's File exists so far; the read waits for the write.
      expect(allFileInstances()).toHaveLength(1);

      gate.resolve(undefined);
      await read;

      expect(allFileInstances()).toHaveLength(2);
      expect(allFileInstances()[1]?.text).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])(
      'returns null when withdrawn during file.text() (unseal: %s)',
      async unseal => {
        const gate = Promise.withResolvers<undefined>();
        makeNextFile({ textGate: gate.promise });
        const reading = posthogCustomStorage.getItem(EVENTS);
        await Promise.resolve();
        sealPostHogStorage();
        if (unseal) {
          unsealPostHogStorage();
        }
        gate.resolve(undefined);
        await expect(reading).resolves.toBeNull();
      }
    );
  });

  describe('setItem', () => {
    it.each([EVENTS, LOGS])('writes %s to Paths.cache', name => {
      posthogCustomStorage.setItem(name, '{}');
      expect(createdFiles()).toEqual([{ base: CACHE, name }]);
    });

    it('never uses Paths.document', () => {
      posthogCustomStorage.setItem(EVENTS, '{}');
      expect(createdFiles().every(file => file.base !== DOCUMENT)).toBe(true);
    });

    it('writes the value with async file.write, never writeSync', async () => {
      posthogCustomStorage.setItem(EVENTS, '{"q":1}');
      await flushAsyncWork();
      const instance = lastFileInstance();
      expect(instance.content).toBe('{"q":1}');
      expect(instance.write).toHaveBeenCalledWith('{"q":1}');
      expect(instance.writeSync).not.toHaveBeenCalled();
    });

    it('swallows a write error without rejecting', async () => {
      makeNextFile({ writeReject: new Error('disk full') });
      expect(() => {
        posthogCustomStorage.setItem(EVENTS, '{}');
      }).not.toThrow();
      await flushAsyncWork();
      expect(lastFileInstance().content).toBeUndefined();
    });

    it('serializes and coalesces burst snapshots for the same key', async () => {
      const gate = Promise.withResolvers<undefined>();
      makeNextFile({ writeGate: gate.promise });
      posthogCustomStorage.setItem(EVENTS, 'v1');
      posthogCustomStorage.setItem(EVENTS, 'v2');
      posthogCustomStorage.setItem(EVENTS, 'v3');

      expect(allFileInstances()).toHaveLength(1);
      expect(allFileInstances()[0]?.write).toHaveBeenCalledTimes(1);
      expect(allFileInstances()[0]?.write).toHaveBeenCalledWith('v1');

      gate.resolve(undefined);
      await flushAsyncWork();

      expect(allFileInstances()).toHaveLength(2);
      expect(allFileInstances()[1]?.write).toHaveBeenCalledTimes(1);
      expect(allFileInstances()[1]?.write).toHaveBeenCalledWith('v3');
      expect(allFileInstances()[1]?.content).toBe('v3');
    });
  });
});

describe('seal', () => {
  it('sealed getItem returns null without touching disk', async () => {
    sealPostHogStorage();
    await expect(posthogCustomStorage.getItem(EVENTS)).resolves.toBeNull();
    expect(expoFileSystemMock.File).not.toHaveBeenCalled();
  });

  it('sealed setItem writes nothing', async () => {
    sealPostHogStorage();
    posthogCustomStorage.setItem(EVENTS, 'payload');
    await flushAsyncWork();
    expect(expoFileSystemMock.File).not.toHaveBeenCalled();
  });

  it('setItem and getItem work again after unseal', async () => {
    sealPostHogStorage();
    unsealPostHogStorage();
    posthogCustomStorage.setItem(EVENTS, 'payload');
    await flushAsyncWork();
    expect(lastFileInstance().content).toBe('payload');
    expect(await posthogCustomStorage.getItem(LOGS)).toBe('[]');
  });

  it('drops unstarted queued writes on seal', async () => {
    const gate = Promise.withResolvers<undefined>();
    makeNextFile({ writeGate: gate.promise });

    posthogCustomStorage.setItem(EVENTS, 'v1');
    posthogCustomStorage.setItem(EVENTS, 'v2');
    sealPostHogStorage();
    gate.resolve(undefined);
    await flushAsyncWork();

    expect(allFileInstances()).toHaveLength(1);
    expect(lastFileInstance().write).toHaveBeenCalledTimes(1);
    expect(lastFileInstance().write).toHaveBeenCalledWith('v1');

    posthogCustomStorage.setItem(EVENTS, 'v3');
    await flushAsyncWork();
    expect(allFileInstances()).toHaveLength(1);
  });
});

describe('purgePostHogPersistence', () => {
  it('does nothing when unsealed', async () => {
    await purgePostHogPersistence();
    expect(expoFileSystemMock.File).not.toHaveBeenCalled();
  });

  it('deletes all four paths when sealed', async () => {
    sealPostHogStorage();
    await purgePostHogPersistence();

    expect(createdPaths()).toEqual(DELETED_PATHS);
    for (const inst of allFileInstances()) {
      expect(inst.delete).toHaveBeenCalled();
    }
  });

  it('drains in-flight writes before deleting files', async () => {
    const gate = Promise.withResolvers<undefined>();
    makeNextFile({ writeGate: gate.promise });

    posthogCustomStorage.setItem(EVENTS, 'late');
    sealPostHogStorage();
    const purge = purgePostHogPersistence();
    await Promise.resolve();

    // The write is still pending, so purge must not delete anything yet.
    expect(allFileInstances()).toHaveLength(1);
    expect(allFileInstances()[0]?.delete).not.toHaveBeenCalled();

    gate.resolve(undefined);
    await purge;

    expect(createdPaths()).toEqual([`${CACHE}/${EVENTS}`, ...DELETED_PATHS]);
    for (const inst of allFileInstances().slice(1)) {
      expect(inst.delete).toHaveBeenCalled();
    }
    expect(allFileInstances()[0]?.content).toBe('late');
  });

  it('waits for an active purge before new setItem and getItem touch disk', async () => {
    const gate = Promise.withResolvers<undefined>();
    makeNextFile({ writeGate: gate.promise });

    posthogCustomStorage.setItem(EVENTS, 'old');
    sealPostHogStorage();
    const purge = purgePostHogPersistence();
    unsealPostHogStorage();
    posthogCustomStorage.setItem(LOGS, 'new');
    const reading = posthogCustomStorage.getItem(LOGS);
    await Promise.resolve();

    // Both unsealed operations wait on the purge barrier; only the old write exists.
    expect(allFileInstances()).toHaveLength(1);

    gate.resolve(undefined);
    await purge;
    await expect(reading).resolves.toBe('[]');
    await flushAsyncWork();

    expect(createdPaths().slice(1)).toEqual([
      ...DELETED_PATHS,
      `${CACHE}/${LOGS}`,
      `${CACHE}/${LOGS}`,
    ]);
    expect(allFileInstances().at(-2)?.content).toBe('new');
    expect(allFileInstances().at(-1)?.text).toHaveBeenCalledTimes(1);
  });
});
