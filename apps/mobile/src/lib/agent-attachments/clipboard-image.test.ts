import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  decodedBase64ByteLength,
  hasClipboardImage,
  hasClipboardText,
  hasClipboardUrl,
  parseClipboardImageData,
  readClipboardImageFile,
} from './clipboard-image';

type FileInstance = {
  exists: boolean;
  uri: string;
  written?: { content: string; encoding?: string };
  write: (content: string, options?: { encoding?: string }) => Promise<void>;
  directory?: { name?: string };
  filename: string;
};

const fileInstances: FileInstance[] = [];

const expoFileSystemMock = vi.hoisted(() => {
  const directoryCreate = vi.fn();
  const Directory = vi.fn(function DirectoryMock(_base: unknown, name: string) {
    return {
      name,
      create: directoryCreate,
    };
  });
  const File = vi.fn(function FileMock(directory: { name?: string }, filename: string) {
    const instance: FileInstance = {
      exists: false,
      uri: `file:///cache/clipboard-images/${filename}`,
      async write(content, options) {
        await Promise.resolve();
        this.written = { content, encoding: options?.encoding };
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

beforeEach(() => {
  vi.clearAllMocks();
  fileInstances.length = 0;
});

afterEach(() => {
  vi.resetAllMocks();
});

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
      _directory: unknown,
      _filename: string
    ) {
      const instance = {
        exists: false,
        uri: 'file:///cache/clipboard-images/pasted-image-uuid-1.png',
        write: vi.fn().mockRejectedValue(new Error('disk full')),
        filename: 'pasted-image-uuid-1.png',
        directory: _directory as { name?: string },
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
