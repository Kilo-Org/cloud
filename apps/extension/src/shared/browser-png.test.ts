/* eslint-disable max-lines -- zero-copy stream recording helpers share PNG fixtures with the suite. */
import { describe, expect, it, vi } from 'vitest';
import { recompressPng, recompressPngBase64 } from './browser-png';
import {
  pngChunk,
  pngChunkCrcMismatches,
  pngChunksOf,
  pngCompressionLevelOf,
  pngScanlinesOf,
  writeRgbPng,
} from './browser-png-test-images';

const NativeBlob = globalThis.Blob;
const NativeReadableStream = globalThis.ReadableStream;
const NativeResponse = globalThis.Response;

/** Records chunks enqueued through a ReadableStream's pull callback and Blob/Response allocations. */
const recordPngRuntime = () => {
  const pulled: Uint8Array<ArrayBuffer>[] = [];
  let blobCalls = 0;
  let responseCalls = 0;

  function RecordingBlob(parts?: BlobPart[], options?: BlobPropertyBag): Blob {
    blobCalls += 1;

    return new NativeBlob(parts, options);
  }

  function RecordingReadableStream(
    source?: UnderlyingSource<Uint8Array<ArrayBuffer>>,
    strategy?: QueuingStrategy<Uint8Array<ArrayBuffer>>
  ): ReadableStream<Uint8Array<ArrayBuffer>> {
    const pull = source?.pull;

    if (source === undefined || pull === undefined) {
      return new NativeReadableStream(source, strategy);
    }

    return new NativeReadableStream(
      {
        ...source,
        pull(controller) {
          if ('byobRequest' in controller) {
            controller.error(new Error('unexpected byte stream'));
            return;
          }

          const recording: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> = {
            close() {
              controller.close();
            },
            get desiredSize() {
              return controller.desiredSize;
            },
            enqueue(chunk) {
              if (chunk !== undefined) {
                pulled.push(chunk);
              }

              controller.enqueue(chunk);
            },
            error(reason) {
              controller.error(reason);
            },
          };

          return pull.call(source, recording);
        },
      },
      strategy
    );
  }

  function RecordingResponse(body?: BodyInit | null, init?: ResponseInit): Response {
    responseCalls += 1;

    return new NativeResponse(body, init);
  }

  return {
    RecordingBlob,
    RecordingReadableStream,
    RecordingResponse,
    calls: () => ({ blobCalls, responseCalls }),
    pulled,
  };
};

const withLeadingIdatChunks = (png: Uint8Array, leading: readonly number[]): Buffer => {
  const bytes = Buffer.from(png);
  const before: Buffer[] = [bytes.subarray(0, 8)];
  const after: Buffer[] = [];
  const idat: Buffer[] = [];
  let offset = 8;

  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const chunk = bytes.subarray(offset, offset + 12 + length);

    if (type === 'IDAT') {
      idat.push(bytes.subarray(offset + 8, offset + 8 + length));
    } else if (idat.length === 0) {
      before.push(chunk);
    } else {
      after.push(chunk);
    }

    offset += 12 + length;
  }

  const data = Buffer.concat(idat);
  const chunks = [...before];
  let position = 0;

  for (const length of leading) {
    chunks.push(pngChunk('IDAT', data.subarray(position, position + length)));
    position += length;
  }

  chunks.push(pngChunk('IDAT', data.subarray(position)), ...after);

  return Buffer.concat(chunks);
};

const withBase64Whitespace = (base64: string): string => {
  const parts: string[] = [];

  for (let index = 0; index < base64.length; index += 16) {
    parts.push(base64.slice(index, index + 16));
  }

  return parts.join('\n \t');
};

const idatRangesOf = (png: Uint8Array): { readonly length: number; readonly offset: number }[] => {
  const bytes = Buffer.from(png);
  const ranges: { readonly length: number; readonly offset: number }[] = [];
  let offset = 8;

  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);

    if (bytes.toString('latin1', offset + 4, offset + 8) === 'IDAT') {
      ranges.push({ length, offset: offset + 8 });
    }

    offset += 12 + length;
  }

  return ranges;
};

const withAdvertisedSpeedHeader = (png: Uint8Array): Uint8Array<ArrayBuffer> => {
  const bytes = Buffer.from(png);
  const chunks: Buffer[] = [bytes.subarray(0, 8)];
  let offset = 8;

  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);

    if (bytes.toString('latin1', offset + 4, offset + 8) === 'IDAT') {
      const data = Buffer.from(bytes.subarray(offset + 8, offset + 8 + length));

      // Advertise FLEVEL 0 while keeping a fully compressed deflate body.
      data[0] = 0x78;
      data[1] = 0x01;
      chunks.push(pngChunk('IDAT', data));
    } else {
      chunks.push(bytes.subarray(offset, offset + 12 + length));
    }

    offset += 12 + length;
  }

  return new Uint8Array(Buffer.concat(chunks));
};

const withNonConsecutiveIdat = (png: Uint8Array): Uint8Array<ArrayBuffer> => {
  const bytes = Buffer.from(png);
  const chunks: Buffer[] = [bytes.subarray(0, 8)];
  let offset = 8;
  let sawIdat = false;
  let inserted = false;

  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);

    if (type === 'IDAT' && sawIdat && !inserted) {
      chunks.push(pngChunk('gAMA', new Uint8Array([0, 0, 177, 143])));
      inserted = true;
    }

    chunks.push(bytes.subarray(offset, offset + 12 + length));

    if (type === 'IDAT') {
      sawIdat = true;
    }

    offset += 12 + length;
  }

  return new Uint8Array(Buffer.concat(chunks));
};

/** What decoding reads: every chunk but the image data verbatim, and the inflated scanlines. */
const expectSameImage = (actual: Uint8Array, expected: Uint8Array): void => {
  expect(pngChunksOf(actual).nonImageChunks).toStrictEqual(pngChunksOf(expected).nonImageChunks);
  expect(pngScanlinesOf(actual).equals(pngScanlinesOf(expected))).toBe(true);
};

const restoreProperty = (
  target: object,
  key: string,
  descriptor: PropertyDescriptor | undefined
): void => {
  if (descriptor === undefined) {
    Reflect.deleteProperty(target, key);
  } else {
    Object.defineProperty(target, key, descriptor);
  }
};

describe('png re-deflate', () => {
  it('re-deflates a speed-compressed PNG into fewer bytes of the same scanlines', async () => {
    const fast = writeRgbPng({ level: 0 });
    const recompressed = await recompressPng(fast);

    expect(pngCompressionLevelOf(fast)).toBe(0);
    expect(pngCompressionLevelOf(recompressed)).toBe(2);
    expect(recompressed.length).toBeLessThan(fast.length);
    expectSameImage(recompressed, fast);
  });

  it('joins split image data into one chunk and keeps every other chunk in place', async () => {
    const gamma = pngChunk('gAMA', new Uint8Array([0, 0, 177, 143]));
    const fast = writeRgbPng({ extraChunks: [gamma], idatChunks: 3, level: 1 });
    const recompressed = await recompressPng(fast);

    expect(pngChunksOf(fast).types).toStrictEqual(['IHDR', 'gAMA', 'IDAT', 'IDAT', 'IDAT', 'IEND']);
    expect(pngChunksOf(recompressed).types).toStrictEqual(['IHDR', 'gAMA', 'IDAT', 'IEND']);
    expectSameImage(recompressed, fast);
  });

  it('leaves a PNG already compressed for size as it is', async () => {
    const png = writeRgbPng({ level: 6 });

    await expect(recompressPng(png)).resolves.toBe(png);
  });

  it('leaves bytes it cannot read as they are', async () => {
    const fast = writeRgbPng({ level: 0 });
    const truncated = fast.slice(0, -20);
    const notPng = new Uint8Array([1, 2, 3]);
    const corrupt = Uint8Array.from(fast);

    // Garble the deflate stream right after its two-byte zlib header (IDAT data starts at byte 41).
    corrupt.fill(255, 43, 60);

    await expect(recompressPng(truncated)).resolves.toBe(truncated);
    await expect(recompressPng(notPng)).resolves.toBe(notPng);
    await expect(recompressPng(corrupt)).resolves.toBe(corrupt);
  });

  it('leaves PNGs with non-consecutive IDAT chunks as they are', async () => {
    const png = withNonConsecutiveIdat(writeRgbPng({ idatChunks: 2, level: 0 }));

    await expect(recompressPng(png)).resolves.toBe(png);
  });

  it('leaves a PNG whose recompressed size is not smaller unchanged', async () => {
    const png = withAdvertisedSpeedHeader(writeRgbPng({ level: 9 }));

    expect(pngCompressionLevelOf(png)).toBe(0);
    await expect(recompressPng(png)).resolves.toBe(png);
  });

  it('writes the PNG CRC-32 for the incrementally streamed IDAT chunk', async () => {
    const fast = writeRgbPng({ idatChunks: 3, level: 0 });
    const recompressed = await recompressPng(fast);

    expect(recompressed.length).toBeLessThan(fast.length);
    expect(pngScanlinesOf(recompressed).equals(pngScanlinesOf(fast))).toBe(true);
    expect(pngChunkCrcMismatches(recompressed)).toStrictEqual([]);
  });

  it('streams IDAT subarray views directly into inflate and deflate', async () => {
    const fast = writeRgbPng({ idatChunks: 3, level: 0 });
    const ranges = idatRangesOf(fast);
    const runtime = recordPngRuntime();

    vi.stubGlobal('ReadableStream', runtime.RecordingReadableStream);
    vi.stubGlobal('Blob', runtime.RecordingBlob);
    vi.stubGlobal('Response', runtime.RecordingResponse);

    try {
      const recompressed = await recompressPng(fast);
      const { blobCalls, responseCalls } = runtime.calls();

      expect({
        blobCalls,
        level: pngCompressionLevelOf(recompressed),
        pulledBuffersShared: runtime.pulled.map(chunk => chunk.buffer === fast.buffer),
        pulledLengths: runtime.pulled.map(chunk => chunk.length),
        pulledOffsets: runtime.pulled.map(chunk => chunk.byteOffset),
        responseCalls,
      }).toStrictEqual({
        blobCalls: 0,
        level: 2,
        pulledBuffersShared: ranges.map(() => true),
        pulledLengths: ranges.map(range => range.length),
        pulledOffsets: ranges.map(range => range.offset),
        responseCalls: 0,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('re-deflates an input view with a non-zero byteOffset', async () => {
    const fast = writeRgbPng({ level: 0 });
    const padded = new Uint8Array(fast.length + 19);

    padded.set(fast, 11);
    const view = padded.subarray(11, 11 + fast.length);
    const recompressed = await recompressPng(view);

    expect(view.byteOffset).toBe(11);
    expect(pngCompressionLevelOf(recompressed)).toBe(2);
    expectSameImage(recompressed, fast);
  });

  it('streams IDAT views from a non-zero byteOffset input without copying', async () => {
    const fast = writeRgbPng({ idatChunks: 3, level: 0 });
    const ranges = idatRangesOf(fast);
    const shift = 11;
    const padded = new Uint8Array(fast.length + shift + 5);
    const runtime = recordPngRuntime();

    padded.set(fast, shift);
    const view = padded.subarray(shift, shift + fast.length);

    vi.stubGlobal('ReadableStream', runtime.RecordingReadableStream);
    vi.stubGlobal('Blob', runtime.RecordingBlob);
    vi.stubGlobal('Response', runtime.RecordingResponse);

    try {
      const recompressed = await recompressPng(view);
      const { blobCalls, responseCalls } = runtime.calls();

      expect({
        blobCalls,
        level: pngCompressionLevelOf(recompressed),
        pulledBuffersShared: runtime.pulled.map(chunk => chunk.buffer === padded.buffer),
        pulledLengths: runtime.pulled.map(chunk => chunk.length),
        pulledOffsets: runtime.pulled.map(chunk => chunk.byteOffset),
        responseCalls,
      }).toStrictEqual({
        blobCalls: 0,
        level: 2,
        pulledBuffersShared: ranges.map(() => true),
        pulledLengths: ranges.map(range => range.length),
        pulledOffsets: ranges.map(range => range.offset + shift),
        responseCalls: 0,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('base64 png re-deflate', () => {
  it('re-deflates a base64 speed-compressed PNG and leaves anything else unchanged', async () => {
    const fast = writeRgbPng({ level: 0 });
    const base64 = Buffer.from(fast).toString('base64');
    const recompressed = await recompressPngBase64(base64);

    expect(recompressed.length).toBeLessThan(base64.length);
    expectSameImage(new Uint8Array(Buffer.from(recompressed, 'base64')), fast);
    await expect(recompressPngBase64('QUJD')).resolves.toBe('QUJD');
    await expect(recompressPngBase64('not base64!')).resolves.toBe('not base64!');
  });

  it('leaves already-compressed screenshots unchanged without decoding them', async () => {
    const gamma = pngChunk('gAMA', new Uint8Array([0, 0, 177, 143]));
    const base64 = Buffer.from(
      writeRgbPng({ extraChunks: [gamma], idatChunks: 3, level: 6 })
    ).toString('base64');
    const atobSpy = vi.spyOn(globalThis, 'atob');

    await expect(recompressPngBase64(base64)).resolves.toBe(base64);
    expect(atobSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('inspects only the PNG header prefix of a large already-compressed screenshot', async () => {
    const base64 = Buffer.from(
      writeRgbPng({ level: 6, size: { height: 128, width: 128 } })
    ).toString('base64');
    const codePointAtSpy = vi.spyOn(String.prototype, 'codePointAt');
    const recompressed = await recompressPngBase64(base64);
    const calls = codePointAtSpy.mock.calls.length;

    codePointAtSpy.mockRestore();
    expect(recompressed).toBe(base64);
    expect(calls).toBeLessThan(500);
  });

  it('inspects across split, empty, one-byte, unpadded, and whitespace-padded base64', async () => {
    const split = withLeadingIdatChunks(writeRgbPng({ level: 6 }), [0, 1]);
    const base64 = withBase64Whitespace(split.toString('base64'));
    const unpadded = base64.replace(/=+$/, '');
    const atobSpy = vi.spyOn(globalThis, 'atob');
    const [whitespaceResult, unpaddedResult] = await Promise.all([
      recompressPngBase64(base64),
      recompressPngBase64(unpadded),
    ]);

    expect(whitespaceResult).toBe(base64);
    expect(unpaddedResult).toBe(unpadded);
    expect(atobSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('leaves truncated, corrupt, and invalid base64 unchanged without decoding it', async () => {
    const compressed = writeRgbPng({ level: 6 });
    const truncated = compressed.slice(0, -10);
    const corrupt = Buffer.from(compressed);

    corrupt.writeUInt32BE(4_294_967_295, 8);

    const inputs = [
      Buffer.from(truncated).toString('base64'),
      corrupt.toString('base64'),
      'QUJD',
      'not base64!',
    ];
    const atobSpy = vi.spyOn(globalThis, 'atob');
    const results = await Promise.all(inputs.map(input => recompressPngBase64(input)));

    expect(results).toStrictEqual(inputs);
    expect(atobSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('re-deflates speed-compressed PNGs with empty and one-byte leading IDAT chunks', async () => {
    const fast = withLeadingIdatChunks(writeRgbPng({ level: 1 }), [0, 1]);
    const recompressed = await recompressPngBase64(fast.toString('base64'));
    const bytes = new Uint8Array(Buffer.from(recompressed, 'base64'));

    expect(pngChunksOf(bytes).types).toStrictEqual(['IHDR', 'IDAT', 'IEND']);
    expectSameImage(bytes, fast);
  });

  it('re-deflates a speed-compressed PNG whose base64 contains ASCII whitespace', async () => {
    const fast = writeRgbPng({ level: 0 });
    const base64 = withBase64Whitespace(Buffer.from(fast).toString('base64'));
    const recompressed = await recompressPngBase64(base64);
    const bytes = new Uint8Array(Buffer.from(recompressed, 'base64'));

    expect(recompressed.length).toBeLessThan(base64.length);
    expectSameImage(bytes, fast);
  });

  it('encodes re-deflated PNGs like standard base64 for every byte remainder', async () => {
    const cases = await Promise.all(
      Array.from({ length: 12 }, (_unused, index) => {
        const width = index + 1;
        const fast = writeRgbPng({ level: 0, size: { height: 24, width } });

        return Promise.all([
          recompressPng(fast),
          recompressPngBase64(Buffer.from(fast).toString('base64')),
        ]);
      })
    );
    const remainders = new Set<number>();

    for (const [recompressed, encoded] of cases) {
      expect(encoded).toBe(Buffer.from(recompressed).toString('base64'));
      remainders.add(recompressed.length % 3);
    }

    expect([...remainders].toSorted((left, right) => left - right)).toStrictEqual([0, 1, 2]);
  });

  it('uses native base64 helpers when available', async () => {
    const fromDescriptor = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64');
    const toDescriptor = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toBase64');
    const fromBase64 = vi.fn(
      (input: string, _options?: { lastChunkHandling?: string }) =>
        new Uint8Array(Buffer.from(input, 'base64'))
    );
    const toBase64 = vi.fn(function toBase64Impl(this: Uint8Array): string {
      return Buffer.from(this).toString('base64');
    });

    Object.defineProperty(Uint8Array, 'fromBase64', {
      configurable: true,
      value: fromBase64,
      writable: true,
    });
    // eslint-disable-next-line no-extend-native -- simulating the native helper used by feature detection.
    Object.defineProperty(Uint8Array.prototype, 'toBase64', {
      configurable: true,
      value: toBase64,
      writable: true,
    });

    try {
      const fast = writeRgbPng({ level: 0 });
      const base64 = Buffer.from(fast).toString('base64');
      const recompressed = await recompressPngBase64(base64);

      expect(recompressed.length).toBeLessThan(base64.length);
      expectSameImage(new Uint8Array(Buffer.from(recompressed, 'base64')), fast);
      // eslint-disable-next-line vitest/prefer-called-once -- the extension config enforces explicit call counts.
      expect(fromBase64).toHaveBeenCalledTimes(1);
      expect(fromBase64.mock.calls[0]?.[1]).toStrictEqual({ lastChunkHandling: 'loose' });
      // eslint-disable-next-line vitest/prefer-called-once -- the extension config enforces explicit call counts.
      expect(toBase64).toHaveBeenCalledTimes(1);
    } finally {
      restoreProperty(Uint8Array, 'fromBase64', fromDescriptor);
      restoreProperty(Uint8Array.prototype, 'toBase64', toDescriptor);
    }
  });

  it('chunks and yields through the fallback base64 path without native helpers', async () => {
    const fromDescriptor = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64');
    const toDescriptor = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toBase64');
    const schedulerDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'scheduler');
    const scheduler = {
      yield: vi.fn(async function (this: unknown) {
        if (this !== scheduler) {
          throw new TypeError('Illegal invocation');
        }
      }),
    };

    Object.defineProperty(Uint8Array, 'fromBase64', {
      configurable: true,
      value: undefined,
      writable: true,
    });
    // eslint-disable-next-line no-extend-native -- simulating absent native helpers for the fallback path.
    Object.defineProperty(Uint8Array.prototype, 'toBase64', {
      configurable: true,
      value: undefined,
      writable: true,
    });
    Object.defineProperty(globalThis, 'scheduler', {
      configurable: true,
      value: scheduler,
      writable: true,
    });

    try {
      const fast = writeRgbPng({ level: 0, size: { height: 384, width: 384 } });
      const base64 = Buffer.from(fast).toString('base64');
      const unpadded = base64.replace(/=+$/, '');
      const spacedUnpadded = withBase64Whitespace(unpadded);
      const recompressed = await recompressPngBase64(base64);
      const unpaddedRecompressed = await recompressPngBase64(unpadded);
      const spacedRecompressed = await recompressPngBase64(spacedUnpadded);
      const recompressedBytes = new Uint8Array(Buffer.from(recompressed, 'base64'));
      const unpaddedBytes = Buffer.from(unpaddedRecompressed, 'base64');
      const spacedBytes = Buffer.from(spacedRecompressed, 'base64');

      expect(recompressed.length).toBeLessThan(base64.length);
      expectSameImage(recompressedBytes, fast);
      expect(unpaddedBytes.equals(recompressedBytes)).toBe(true);
      expect(spacedBytes.equals(recompressedBytes)).toBe(true);
      expect(scheduler.yield.mock.calls.length).toBeGreaterThan(0);
    } finally {
      restoreProperty(globalThis, 'scheduler', schedulerDescriptor);
      restoreProperty(Uint8Array, 'fromBase64', fromDescriptor);
      restoreProperty(Uint8Array.prototype, 'toBase64', toDescriptor);
    }
  });

  it('rejects invalid base64 after a speed-compressed header without re-encoding', async () => {
    const fast = writeRgbPng({ level: 0 });
    const base64 = Buffer.from(fast).toString('base64');
    const invalid = `${base64.slice(0, -8)}!${base64.slice(-7)}`;
    const patched = `${base64.slice(0, -8)}${base64.slice(-8, -7)}=${base64.slice(-6)}`;

    await expect(recompressPngBase64(invalid)).resolves.toBe(invalid);
    await expect(recompressPngBase64(patched)).resolves.toBe(patched);
  });
});
