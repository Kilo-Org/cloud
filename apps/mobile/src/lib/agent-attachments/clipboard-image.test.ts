import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Crypto from 'expo-crypto';

import {
  clearClipboardImages,
  CLIPBOARD_IMAGE_MAX_BYTES,
  CLIPBOARD_IMAGE_MAX_FILES,
  decodedBase64ByteLength,
  hasClipboardImage,
  hasClipboardText,
  hasClipboardUrl,
  parseClipboardImageData,
  readClipboardImageFile,
} from './clipboard-image';

type FakeEntry = {
  uri: string;
  size: number;
  exists: boolean;
  delete: () => void;
};

type FileInstance = {
  exists: boolean;
  uri: string;
  size: number;
  written?: { content: string; encoding?: string };
  write: (content: string, options?: { encoding?: string }) => Promise<void>;
  delete: () => void;
  directory?: { name?: string; entries?: FileInstance[] };
  filename: string;
};

const fileInstances: FileInstance[] = [];

const expoFileSystemMock = vi.hoisted(() => {
  const state = {
    directoryExists: false,
    entries: [] as { uri?: string; size?: number; delete?: () => void }[],
    listCalls: 0,
  };
  const directoryCreate = vi.fn((_options?: unknown) => {
    state.directoryExists = true;
  });
  const directoryDelete = vi.fn(() => {
    state.directoryExists = false;
    state.entries.length = 0;
  });
  const Directory = vi.fn(function DirectoryMock(_base: unknown, name: string) {
    return {
      name,
      entries: state.entries,
      get exists() {
        return state.directoryExists;
      },
      create(options: unknown) {
        state.directoryExists = true;
        directoryCreate(options);
      },
      list() {
        state.listCalls += 1;
        return [...state.entries];
      },
      delete() {
        directoryDelete();
      },
    };
  });
  const File = vi.fn(function FileMock(
    directory: { name?: string; entries?: FileInstance[] },
    filename: string
  ) {
    const instance: FileInstance = {
      exists: false,
      uri: `file:///cache/clipboard-images/${filename}`,
      size: 0,
      async write(content, options) {
        await Promise.resolve();
        this.written = { content, encoding: options?.encoding };
        this.exists = true;
        if (directory.entries && !directory.entries.includes(instance)) {
          directory.entries.push(instance);
        }
      },
      delete() {
        instance.exists = false;
        const entries = directory.entries;
        if (entries) {
          const index = entries.indexOf(instance);
          if (index !== -1) {
            entries.splice(index, 1);
          }
        }
      },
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
    state,
  };
});

vi.mock('expo-file-system', () => ({
  Directory: expoFileSystemMock.Directory,
  File: expoFileSystemMock.File,
  Paths: expoFileSystemMock.Paths,
}));

const clipboardMock = vi.hoisted(() => ({
  hasImageAsync: vi.fn(),
  hasStringAsync: vi.fn(),
  hasUrlAsync: vi.fn(),
  getImageAsync: vi.fn(),
}));

vi.mock('expo-clipboard', () => ({
  hasImageAsync: clipboardMock.hasImageAsync,
  hasStringAsync: clipboardMock.hasStringAsync,
  hasUrlAsync: clipboardMock.hasUrlAsync,
  getImageAsync: clipboardMock.getImageAsync,
}));

vi.mock('expo-crypto', () => ({
  randomUUID: vi.fn(() => 'uuid-1'),
}));

let uuidCounter = 0;

beforeEach(async () => {
  fileInstances.length = 0;
  expoFileSystemMock.state.entries.length = 0;
  expoFileSystemMock.state.directoryExists = false;
  expoFileSystemMock.state.listCalls = 0;
  await clearClipboardImages();
  vi.clearAllMocks();
  clipboardMock.hasImageAsync.mockReset();
  clipboardMock.hasStringAsync.mockReset();
  clipboardMock.hasUrlAsync.mockReset();
  clipboardMock.getImageAsync.mockReset();
  uuidCounter = 1;
  vi.mocked(Crypto.randomUUID).mockImplementation(() => {
    const id = uuidCounter;
    uuidCounter += 1;
    return `uuid-${id}`;
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

function seedFakeEntry(filename: string, size: number): FakeEntry {
  const entry: FakeEntry = {
    uri: `file:///cache/clipboard-images/${filename}`,
    size,
    exists: true,
    delete: vi.fn(() => {
      entry.exists = false;
      const index = expoFileSystemMock.state.entries.indexOf(entry);
      if (index !== -1) {
        expoFileSystemMock.state.entries.splice(index, 1);
      }
    }),
  };
  expoFileSystemMock.state.entries.push(entry);
  return entry;
}

describe('parseClipboardImageData', () => {
  it('parses a PNG data URI and returns the base64 payload with extension png', () => {
    const result = parseClipboardImageData('data:image/png;base64,iVBORw0KGgo=');
    expect(result).toEqual({
      base64: 'iVBORw0KGgo=',
      mimeType: 'image/png',
      extension: 'png',
    });
  });

  it('parses a JPEG data URI and returns extension jpg', () => {
    const result = parseClipboardImageData('data:image/jpeg;base64,/9j/4AAQ');
    expect(result).toEqual({
      base64: '/9j/4AAQ',
      mimeType: 'image/jpeg',
      extension: 'jpg',
    });
  });

  it('returns null for a bare base64 string with no data: prefix', () => {
    expect(parseClipboardImageData('iVBORw0KGgo=')).toBeNull();
  });

  it('returns null for an unsupported image type (gif)', () => {
    expect(parseClipboardImageData('data:image/gif;base64,AAA')).toBeNull();
  });

  it('returns null for an empty PNG payload', () => {
    expect(parseClipboardImageData('data:image/png;base64,')).toBeNull();
  });

  it('returns null for a text/plain data URI', () => {
    expect(parseClipboardImageData('data:text/plain;base64,AAA')).toBeNull();
  });

  it("returns 'too-large' without slicing the base64 data when the decoded size exceeds maxBytes", () => {
    const payload = 'iVBORw0KGgo=';
    const data = `data:image/png;base64,${payload}`;
    const sliceSpy = vi.spyOn(String.prototype, 'slice');
    try {
      expect(parseClipboardImageData(data, 7)).toBe('too-large');
      expect(sliceSpy.mock.results.some(result => result.value === payload)).toBe(false);
    } finally {
      sliceSpy.mockRestore();
    }
  });

  it('accepts data whose decoded size equals maxBytes and rejects one byte over', () => {
    // 'iVBORw0KGgo=' decodes to 8 bytes.
    const data = 'data:image/png;base64,iVBORw0KGgo=';
    expect(parseClipboardImageData(data, 8)).toEqual({
      base64: 'iVBORw0KGgo=',
      mimeType: 'image/png',
      extension: 'png',
    });
    expect(parseClipboardImageData(data, 7)).toBe('too-large');
  });

  it('excludes surrounding whitespace from size checks and returns the trimmed data', () => {
    const data = 'data:image/png;base64, \n\tiVBORw0KGgo=\t \n';
    expect(parseClipboardImageData(data, 8)).toEqual({
      base64: 'iVBORw0KGgo=',
      mimeType: 'image/png',
      extension: 'png',
    });
    expect(parseClipboardImageData(data, 7)).toBe('too-large');
  });

  it('returns null for empty or whitespace-only data when maxBytes is set', () => {
    expect(parseClipboardImageData('data:image/png;base64,', 10)).toBeNull();
    expect(parseClipboardImageData('data:image/png;base64,   \n\t ', 10)).toBeNull();
  });

  it('applies maxBytes of 0 and skips the bound when maxBytes is omitted', () => {
    const data = 'data:image/png;base64,iVBORw0KGgo=';
    expect(parseClipboardImageData(data, 0)).toBe('too-large');
    expect(parseClipboardImageData(data)).toEqual({
      base64: 'iVBORw0KGgo=',
      mimeType: 'image/png',
      extension: 'png',
    });
  });

  it('returns null for unsupported types and missing commas even when maxBytes is set', () => {
    expect(parseClipboardImageData('data:image/gif;base64,AAA', 10)).toBeNull();
    expect(parseClipboardImageData('data:image/png;base64', 10)).toBeNull();
    expect(parseClipboardImageData('iVBORw0KGgo=', 10)).toBeNull();
  });
});

describe('decodedBase64ByteLength', () => {
  it('decodes an unpadded payload exactly', () => {
    expect(decodedBase64ByteLength('TWFu')).toBe(3);
    expect(decodedBase64ByteLength('AAAA')).toBe(3);
  });

  it('decodes a single-padded payload exactly', () => {
    expect(decodedBase64ByteLength('TWE=')).toBe(2);
    expect(decodedBase64ByteLength('iVBORw0KGgo=')).toBe(8);
  });

  it('decodes a double-padded payload exactly', () => {
    expect(decodedBase64ByteLength('TQ==')).toBe(1);
    expect(decodedBase64ByteLength('AA==')).toBe(1);
  });

  it('returns 0 for an empty payload', () => {
    expect(decodedBase64ByteLength('')).toBe(0);
  });

  it('measures bounded spans and handles padding at the end bound', () => {
    expect(decodedBase64ByteLength('xxTWFu  ', 2, 6)).toBe(3);
    expect(decodedBase64ByteLength('xxTWE=  ', 2, 6)).toBe(2);
    expect(decodedBase64ByteLength('xxTQ==  ', 2, 6)).toBe(1);
    expect(decodedBase64ByteLength('xxTWFu')).toBe(4);
  });
});

describe('hasClipboardImage', () => {
  it('returns true when hasImageAsync resolves true', async () => {
    clipboardMock.hasImageAsync.mockResolvedValue(true);
    await expect(hasClipboardImage()).resolves.toBe(true);
  });

  it('returns false when hasImageAsync rejects', async () => {
    clipboardMock.hasImageAsync.mockRejectedValue(new Error('denied'));
    await expect(hasClipboardImage()).resolves.toBe(false);
  });
});

describe('hasClipboardUrl', () => {
  it('returns true when hasUrlAsync resolves true', async () => {
    clipboardMock.hasUrlAsync.mockResolvedValue(true);
    await expect(hasClipboardUrl()).resolves.toBe(true);
  });

  it('returns false when hasUrlAsync rejects', async () => {
    clipboardMock.hasUrlAsync.mockRejectedValue(new Error('denied'));
    await expect(hasClipboardUrl()).resolves.toBe(false);
  });
});

describe('hasClipboardText', () => {
  it('returns true when hasStringAsync resolves true', async () => {
    clipboardMock.hasStringAsync.mockResolvedValue(true);
    await expect(hasClipboardText()).resolves.toBe(true);
  });

  it('returns false when hasStringAsync rejects', async () => {
    clipboardMock.hasStringAsync.mockRejectedValue(new Error('unavailable'));
    await expect(hasClipboardText()).resolves.toBe(false);
  });
});

describe('readClipboardImageFile', () => {
  it('writes a PNG file with the correct name and encoding', async () => {
    clipboardMock.getImageAsync.mockResolvedValue({
      data: 'data:image/png;base64,iVBORw0KGgo=',
    });

    const result = await readClipboardImageFile();

    expect(result).toEqual({
      uri: 'file:///cache/clipboard-images/pasted-image-uuid-1.png',
      name: 'pasted-image.png',
      mimeType: 'image/png',
    });

    expect(expoFileSystemMock.Directory).toHaveBeenCalledWith('file:///cache', 'clipboard-images');
    expect(expoFileSystemMock.directoryCreate).toHaveBeenCalledWith({
      idempotent: true,
      intermediates: true,
    });
    expect(expoFileSystemMock.File).toHaveBeenCalled();
    const file = fileInstances[0];
    expect(file?.filename).toBe('pasted-image-uuid-1.png');
    expect(file?.written).toEqual({ content: 'iVBORw0KGgo=', encoding: 'base64' });
  });

  it('returns null when getImageAsync resolves null', async () => {
    clipboardMock.getImageAsync.mockResolvedValue(null);

    const result = await readClipboardImageFile();

    expect(result).toBeNull();
    expect(fileInstances).toHaveLength(0);
  });

  it('returns null when getImageAsync rejects', async () => {
    clipboardMock.getImageAsync.mockRejectedValue(new Error('denied'));

    const result = await readClipboardImageFile();

    expect(result).toBeNull();
    expect(fileInstances).toHaveLength(0);
  });

  it('returns null when the data URI is unparseable', async () => {
    clipboardMock.getImageAsync.mockResolvedValue({
      data: 'data:image/gif;base64,AAA',
    });

    const result = await readClipboardImageFile();

    expect(result).toBeNull();
    expect(fileInstances).toHaveLength(0);
  });

  it('returns null when saving the image fails', async () => {
    clipboardMock.getImageAsync.mockResolvedValue({
      data: 'data:image/png;base64,iVBORw0KGgo=',
    });
    expoFileSystemMock.File.mockImplementationOnce(function FileFail(
      directory: { name?: string; entries?: FileInstance[] },
      _filename: string
    ) {
      const instance: FileInstance = {
        exists: false,
        uri: 'file:///cache/clipboard-images/pasted-image-uuid-1.png',
        size: 0,
        write: vi.fn().mockRejectedValue(new Error('disk full')),
        delete() {
          instance.exists = false;
        },
        filename: 'pasted-image-uuid-1.png',
        directory,
      };
      fileInstances.push(instance);
      return instance;
    });

    const result = await readClipboardImageFile();

    expect(result).toBeNull();
  });

  it("returns 'too-large' when maxBytes is set and the decoded payload exceeds it", async () => {
    // 'iVBORw0KGgo=' decodes to 8 bytes.
    clipboardMock.getImageAsync.mockResolvedValue({
      data: 'data:image/png;base64,iVBORw0KGgo=',
    });

    const result = await readClipboardImageFile(7);

    expect(result).toBe('too-large');
    expect(expoFileSystemMock.Directory).not.toHaveBeenCalled();
    expect(fileInstances).toHaveLength(0);
  });

  it('writes the file when the decoded payload is within maxBytes', async () => {
    clipboardMock.getImageAsync.mockResolvedValue({
      data: 'data:image/png;base64,iVBORw0KGgo=',
    });

    const result = await readClipboardImageFile(8);

    expect(result).toEqual({
      uri: 'file:///cache/clipboard-images/pasted-image-uuid-1.png',
      name: 'pasted-image.png',
      mimeType: 'image/png',
    });
    expect(fileInstances).toHaveLength(1);
  });

  it('does not apply the bound when maxBytes is omitted', async () => {
    clipboardMock.getImageAsync.mockResolvedValue({
      data: 'data:image/png;base64,iVBORw0KGgo=',
    });

    const result = await readClipboardImageFile();

    expect(result).toEqual({
      uri: 'file:///cache/clipboard-images/pasted-image-uuid-1.png',
      name: 'pasted-image.png',
      mimeType: 'image/png',
    });
    expect(fileInstances).toHaveLength(1);
  });
});

describe('clearClipboardImages', () => {
  it('deletes entries in bounded batches and never calls directory delete', async () => {
    expoFileSystemMock.state.directoryExists = true;
    const entries = Array.from({ length: 40 }, (_, index) =>
      seedFakeEntry(`leftover-${index}.png`, 10)
    );

    const clearPromise = clearClipboardImages();

    // The first batch runs synchronously before the first yield; the rest wait.
    const deletedAfterFirstTurn = entries.filter(entry => !entry.exists).length;
    expect(deletedAfterFirstTurn).toBeGreaterThan(0);
    expect(deletedAfterFirstTurn).toBeLessThan(entries.length);
    expect(expoFileSystemMock.directoryDelete).not.toHaveBeenCalled();

    await clearPromise;

    expect(entries.every(entry => !entry.exists)).toBe(true);
    expect(expoFileSystemMock.directoryDelete).not.toHaveBeenCalled();
  });

  it('resolves without throwing when the directory is absent', async () => {
    expoFileSystemMock.state.directoryExists = false;

    await expect(clearClipboardImages()).resolves.toBeUndefined();
    expect(expoFileSystemMock.directoryDelete).not.toHaveBeenCalled();
  });

  it('resolves without throwing when entry deletion fails', async () => {
    expoFileSystemMock.state.directoryExists = true;
    const failing: FakeEntry = {
      uri: 'file:///cache/clipboard-images/failing.png',
      size: 10,
      exists: true,
      delete: vi.fn(() => {
        throw new Error('permission denied');
      }),
    };
    seedFakeEntry('ok.png', 10);
    expoFileSystemMock.state.entries.push(failing);

    await expect(clearClipboardImages()).resolves.toBeUndefined();
    expect(failing.delete).toHaveBeenCalled();
    expect(expoFileSystemMock.directoryDelete).not.toHaveBeenCalled();
  });

  it('fences an in-flight pre-boundary write from registering after the clear', async () => {
    clipboardMock.getImageAsync.mockResolvedValue({
      data: 'data:image/png;base64,iVBORw0KGgo=',
    });
    const deferred: { finishWrite?: () => void } = {};
    expoFileSystemMock.File.mockImplementationOnce(function DeferredWrite(
      directory: { name?: string; entries?: FileInstance[] },
      filename: string
    ) {
      const instance: FileInstance = {
        exists: false,
        uri: `file:///cache/clipboard-images/${filename}`,
        size: 0,
        write: () =>
          new Promise<void>(resolve => {
            deferred.finishWrite = () => {
              instance.exists = true;
              directory.entries?.push(instance);
              resolve();
            };
          }),
        delete: vi.fn(() => {
          instance.exists = false;
          const entries = directory.entries;
          const index = entries?.indexOf(instance) ?? -1;
          if (entries && index !== -1) {
            entries.splice(index, 1);
          }
        }),
        filename,
        directory,
      };
      fileInstances.push(instance);
      return instance;
    });

    const pastePromise = readClipboardImageFile();
    await vi.waitFor(() => {
      expect(deferred.finishWrite).toBeTypeOf('function');
    });
    await clearClipboardImages();
    deferred.finishWrite?.();

    const result = await pastePromise;

    expect(result).toBeNull();
    expect(fileInstances[0]?.delete).toHaveBeenCalled();
    expect(expoFileSystemMock.state.entries).toHaveLength(0);

    // A fresh paste after the boundary still writes and stays bounded.
    clipboardMock.getImageAsync.mockResolvedValue({
      data: 'data:image/png;base64,iVBORw0KGgo=',
    });
    const afterResult = await readClipboardImageFile();
    expect(afterResult).not.toBeNull();
    expect(expoFileSystemMock.state.entries).toHaveLength(1);
  });
});

describe('clipboard image cache bounds', () => {
  it('uses caps at or above the maximum live composer attachment set', () => {
    expect(CLIPBOARD_IMAGE_MAX_FILES).toBeGreaterThanOrEqual(5 * 4);
    expect(CLIPBOARD_IMAGE_MAX_BYTES).toBeGreaterThanOrEqual(20_000_000 * 5);
  });

  it('evicts prior-process leftovers past the entry cap while keeping the new paste', async () => {
    clipboardMock.getImageAsync.mockResolvedValue({
      data: 'data:image/png;base64,iVBORw0KGgo=',
    });
    const leftovers = Array.from({ length: CLIPBOARD_IMAGE_MAX_FILES + 5 }, (_, index) =>
      seedFakeEntry(`prior-${index}.png`, 100)
    );

    const result = await readClipboardImageFile();

    expect(result).toEqual({
      uri: 'file:///cache/clipboard-images/pasted-image-uuid-1.png',
      name: 'pasted-image.png',
      mimeType: 'image/png',
    });
    expect(expoFileSystemMock.state.entries).toHaveLength(CLIPBOARD_IMAGE_MAX_FILES);
    const evictedOldest = leftovers.slice(0, 6);
    expect(evictedOldest.every(entry => !entry.exists)).toBe(true);
    const keptPrior = leftovers.slice(6);
    expect(keptPrior.every(entry => entry.exists)).toBe(true);
    const written = fileInstances[0];
    expect(written?.exists).toBe(true);
  });

  it('evicts oldest leftovers past the byte cap while keeping the new paste', async () => {
    clipboardMock.getImageAsync.mockResolvedValue({
      data: 'data:image/png;base64,iVBORw0KGgo=',
    });
    const leftovers = Array.from({ length: 6 }, (_, index) =>
      seedFakeEntry(`prior-${index}.png`, 20_000_000)
    );

    const result = await readClipboardImageFile();

    expect(result).not.toBeNull();
    // 6 x 20 MB + 8 B exceeds the 100 MB cap, so the oldest two must go.
    expect(leftovers[0]?.exists).toBe(false);
    expect(leftovers[1]?.exists).toBe(false);
    expect(leftovers[2]?.exists).toBe(true);
    expect(fileInstances[0]?.exists).toBe(true);
    expect(expoFileSystemMock.state.entries.length).toBeLessThanOrEqual(5);
  });

  it('evicts oldest tracked entries past the cap and protects recent ones', async () => {
    clipboardMock.getImageAsync.mockResolvedValue({
      data: 'data:image/png;base64,iVBORw0KGgo=',
    });

    const total = CLIPBOARD_IMAGE_MAX_FILES + 3;
    for (let index = 0; index < total; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- sequential pastes must register in order
      await readClipboardImageFile();
    }

    expect(fileInstances).toHaveLength(total);
    expect(expoFileSystemMock.state.entries).toHaveLength(CLIPBOARD_IMAGE_MAX_FILES);
    // The oldest overflow entries were evicted, the newest five stay protected.
    expect(fileInstances[0]?.exists).toBe(false);
    expect(fileInstances[1]?.exists).toBe(false);
    expect(fileInstances[2]?.exists).toBe(false);
    const newest = [...fileInstances].slice(-5);
    expect(newest.every(file => file.exists)).toBe(true);
  });

  it('prunes externally deleted tracked files from the registry during a sweep', async () => {
    clipboardMock.getImageAsync.mockResolvedValue({
      data: 'data:image/png;base64,iVBORw0KGgo=',
    });
    seedFakeEntry('leftover.png', 10);

    const externalDeleteNewest = (): void => {
      fileInstances.at(-1)?.delete();
    };

    for (let index = 0; index < CLIPBOARD_IMAGE_MAX_FILES; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- sequential pastes build the tracked registry
      expect(await readClipboardImageFile()).not.toBeNull();
      externalDeleteNewest();
    }
    // Stale tracked entries now exceed the file cap, forcing a full sweep that
    // must reconcile the registry with the on-disk listing.
    expect(await readClipboardImageFile()).not.toBeNull();
    externalDeleteNewest();

    const listCallsAfterSweep = expoFileSystemMock.state.listCalls;
    expect(await readClipboardImageFile()).not.toBeNull();

    // The next paste is under both caps once stale entries are pruned, so it
    // must not trigger another directory sweep.
    expect(expoFileSystemMock.state.listCalls).toBe(listCallsAfterSweep);
  });

  it('does not mark bounds initialized when a sweep is invalidated by a boundary clear', async () => {
    clipboardMock.getImageAsync.mockResolvedValue({
      data: 'data:image/png;base64,iVBORw0KGgo=',
    });
    const trigger = seedFakeEntry('first-0.png', 10);
    for (let index = 1; index <= CLIPBOARD_IMAGE_MAX_FILES + 4; index += 1) {
      seedFakeEntry(`first-${index}.png`, 10);
    }
    let clearPromise: Promise<void> = Promise.resolve();
    let clearStarted = false;
    const originalDelete = trigger.delete;
    trigger.delete = vi.fn(() => {
      originalDelete();
      if (!clearStarted) {
        clearStarted = true;
        clearPromise = clearClipboardImages();
      }
    });

    const firstPaste = readClipboardImageFile();
    expect(await firstPaste).toBeNull();
    await clearPromise;
    expect(expoFileSystemMock.state.entries).toHaveLength(0);

    const secondAccountLeftovers = Array.from(
      { length: CLIPBOARD_IMAGE_MAX_FILES + 3 },
      (_, index) => seedFakeEntry(`second-${index}.png`, 10)
    );
    const result = await readClipboardImageFile();

    expect(result).not.toBeNull();
    // The boundary reset boundsInitialized, so the next account's first paste
    // must still run the initial leftover sweep and enforce the caps.
    expect(expoFileSystemMock.state.entries).toHaveLength(CLIPBOARD_IMAGE_MAX_FILES);
    expect(secondAccountLeftovers[0]?.exists).toBe(false);
  });
});
