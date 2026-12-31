/* eslint-disable max-lines -- zero-copy stream recording helpers share PNG fixtures with the suite. */
import { describe, expect, it, vi } from 'vitest';
import { recompressPng, recompressPngBase64 } from './browser-png';
import {
  pngChunk,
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

const concatBytes = (parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> =>
  new Uint8Array(Buffer.concat(parts.map(part => Buffer.from(part))));

/** A valid stored-block zlib stream, so a large raw image stays cheap to build in tests. */
const storedZlibStream = (data: Uint8Array): Uint8Array => {
  const parts: Uint8Array[] = [new Uint8Array([0x78, 0x01])];
  let offset = 0;

  do {
    const length = Math.min(65_535, data.length - offset);
    const header = new Uint8Array(5);

    header[0] = offset + length >= data.length ? 1 : 0;
    header[1] = length & 255;
    header[2] = length >>> 8;

    const inverse = ~length & 0xffff;

    header[3] = inverse & 255;
    header[4] = inverse >>> 8;
    parts.push(header, data.subarray(offset, offset + length));
    offset += length;
  } while (offset < data.length);

  let low = 1;
  let high = 0;

  for (const byte of data) {
    low = (low + byte) % 65_521;
    high = (high + low) % 65_521;
  }

  parts.push(new Uint8Array([high >>> 8, high & 255, low >>> 8, low & 255]));

  return concatBytes(parts);
};

/** A large speed-compressed PNG whose recompressed IDAT spans several bounded work slices. */
const largeStoredPng = (): Uint8Array<ArrayBuffer> => {
  const scanlines = new Uint8Array(800 * 1024);
  let state = 1;

  for (let index = 0; index < scanlines.length; index += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    scanlines[index] = index % 10 < 3 ? 0 : state >>> 24;
  }

  const header = new Uint8Array(13);

  header[8] = 8;
  header[9] = 2;

  return concatBytes([
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', storedZlibStream(scanlines)),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
};

const countEventLoopYields = (): (() => number) => {
  const originalSetImmediate = globalThis.setImmediate;
  let yields = 0;

  vi.stubGlobal('setImmediate', (callback: () => void) => {
    yields += 1;
    return originalSetImmediate(callback);
  });

  return () => yields;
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

  it('yields between bounded IDAT copy and CRC32 slices for large recompressed data', async () => {
    const png = largeStoredPng();
    const stopYields = countEventLoopYields();

    try {
      const recompressed = await recompressPng(png);
      const yields = stopYields();

      expect(pngCompressionLevelOf(recompressed)).toBe(2);
      expect(recompressed.length).toBeLessThan(png.length);
      expectSameImage(recompressed, png);
      expect(yields).toBeGreaterThanOrEqual(2);
    } finally {
      vi.unstubAllGlobals();
    }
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

  it('yields between bounded base64 conversion and copy slices for large screenshots', async () => {
    const png = largeStoredPng();
    const base64 = Buffer.from(png).toString('base64');
    const originalAtob = globalThis.atob;
    const originalBtoa = globalThis.btoa;
    const atobLengths: number[] = [];
    const btoaLengths: number[] = [];
    const atobSpy = vi.spyOn(globalThis, 'atob').mockImplementation(input => {
      atobLengths.push(input.length);
      return originalAtob(input);
    });
    const btoaSpy = vi.spyOn(globalThis, 'btoa').mockImplementation(input => {
      btoaLengths.push(input.length);
      return originalBtoa(input);
    });
    const stopYields = countEventLoopYields();

    try {
      const recompressedBase64 = await recompressPngBase64(base64);
      const yields = stopYields();
      const bytes = new Uint8Array(Buffer.from(recompressedBase64, 'base64'));

      expect(recompressedBase64.length).toBeLessThan(base64.length);
      expect(pngCompressionLevelOf(bytes)).toBe(2);
      expectSameImage(bytes, png);
      expect(atobLengths.length).toBeGreaterThan(1);
      expect(btoaLengths.length).toBeGreaterThan(1);
      expect(Math.max(...atobLengths)).toBeLessThan(base64.length / 2);
      expect(Math.max(...btoaLengths)).toBeLessThan(base64.length / 2);
      expect(yields).toBeGreaterThan(0);
    } finally {
      atobSpy.mockRestore();
      btoaSpy.mockRestore();
      vi.unstubAllGlobals();
    }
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
});
