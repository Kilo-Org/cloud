/* eslint-disable max-lines, import/no-nodejs-modules -- zero-copy stream recording helpers share PNG fixtures with the suite. */
import { crc32, deflateSync } from 'node:zlib';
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

  return parts.join('\n \t\r\f');
};

const expectBoundedBase64Chunks = (lengths: readonly number[], groupSize: number): void => {
  expect(lengths.length).toBeGreaterThan(1);
  expect(Math.max(...lengths)).toBeLessThanOrEqual(65_536);
  expect(
    lengths.every(
      (length, index) => length > 0 && (index === lengths.length - 1 || length % groupSize === 0)
    )
  ).toBe(true);
};

const regexReplacementContextLengths = (
  calls: readonly (readonly unknown[])[],
  contexts: readonly unknown[],
  source: string
): number[] =>
  calls.flatMap((call, index) => {
    const [pattern] = call;
    const context = contexts[index];

    return pattern instanceof RegExp && pattern.source === source && typeof context === 'string'
      ? [context.length]
      : [];
  });

const chunkCrcSummary = (
  png: Uint8Array
): { readonly idatSlices: number; readonly mismatchedCrcs: number } => {
  const bytes = Buffer.from(png);
  let mismatchedCrcs = 0;
  let idatSlices = 0;
  let offset = 8;

  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 8 + length;

    if (bytes.readUInt32BE(end) !== crc32(bytes.subarray(offset + 4, end)) >>> 0) {
      mismatchedCrcs += 1;
    }

    if (bytes.toString('latin1', offset + 4, offset + 8) === 'IDAT') {
      idatSlices += Math.ceil(length / 32_768);
    }

    offset = end + 4;
  }

  return { idatSlices, mismatchedCrcs };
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

  it('writes matching CRC-32 trailers for every recompressed chunk', async () => {
    const gamma = pngChunk('gAMA', new Uint8Array([0, 0, 177, 143]));
    const fast = writeRgbPng({ extraChunks: [gamma], idatChunks: 3, level: 0 });
    const recompressed = await recompressPng(fast);
    const bytes = Buffer.from(recompressed);
    let offset = 8;
    let chunks = 0;

    while (offset < bytes.length) {
      const length = bytes.readUInt32BE(offset);
      const end = offset + 8 + length;

      expect(bytes.readUInt32BE(end)).toBe(crc32(bytes.subarray(offset + 4, end)) >>> 0);
      offset = end + 4;
      chunks += 1;
    }

    expect(offset).toBe(bytes.length);
    expect(chunks).toBeGreaterThan(0);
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

  it('encodes and decodes in bounded whole-group base64 chunks', async () => {
    const extraLengths = [80_000, 79_998, 79_999];
    const fixtures = await Promise.all(
      extraLengths.map(async extraLength => {
        const fast = writeRgbPng({
          extraChunks: [pngChunk('tEXt', Buffer.alloc(extraLength, 0x61))],
          level: 0,
          size: { height: 32, width: 32 },
        });

        return {
          base64: Buffer.from(fast).toString('base64'),
          expected: Buffer.from(await recompressPng(fast)).toString('base64'),
        };
      })
    );

    let decodeLengths: number[] = [];
    let encodeLengths: number[] = [];
    const runs: { readonly decode: number[]; readonly encode: number[] }[] = [];
    const unpaddedRemainders = new Set<number>();
    const nativeAtob = globalThis.atob;
    const nativeBtoa = globalThis.btoa;
    const fromCodePointSpy = vi.spyOn(String, 'fromCodePoint');
    let fromCodePointLengths: number[] = [];

    vi.stubGlobal('atob', (input: string) => {
      decodeLengths.push(input.length);

      return nativeAtob(input);
    });
    vi.stubGlobal('btoa', (input: string) => {
      encodeLengths.push(input.length);

      return nativeBtoa(input);
    });

    const convert = async (input: string): Promise<string> => {
      decodeLengths = [];
      encodeLengths = [];

      const result = await recompressPngBase64(input);

      runs.push({ decode: [...decodeLengths], encode: [...encodeLengths] });

      return result;
    };

    try {
      for (const fixture of fixtures) {
        const unpadded = fixture.base64.replace(/=+$/, '');

        unpaddedRemainders.add(unpadded.length % 4);
        // eslint-disable-next-line no-await-in-loop -- Conversion runs are recorded in order by the atob and btoa stubs.
        await expect(convert(fixture.base64)).resolves.toBe(fixture.expected);
        // eslint-disable-next-line no-await-in-loop -- Conversion runs are recorded in order by the atob and btoa stubs.
        await expect(convert(unpadded)).resolves.toBe(fixture.expected);
      }

      fromCodePointLengths = fromCodePointSpy.mock.calls.map(call => call.length);
    } finally {
      vi.unstubAllGlobals();
      fromCodePointSpy.mockRestore();
    }

    expect(fromCodePointLengths.length).toBeGreaterThan(0);
    expect(fromCodePointLengths.every(length => length <= 2048)).toBe(true);
    expect([...unpaddedRemainders].toSorted((left, right) => left - right)).toStrictEqual([
      0, 2, 3,
    ]);
    expect(runs).toHaveLength(fixtures.length * 2);

    for (const run of runs) {
      expectBoundedBase64Chunks(run.decode, 4);
      expectBoundedBase64Chunks(run.encode, 3);
    }
  });

  it('yields to a macrotask while converting large payloads', async () => {
    const extra = Buffer.alloc(700_000, 0x62);
    const fast = writeRgbPng({
      extraChunks: [pngChunk('tEXt', extra)],
      level: 0,
      size: { height: 32, width: 32 },
    });
    const base64 = Buffer.from(fast).toString('base64');
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    let delays: readonly unknown[] = [];

    try {
      await recompressPngBase64(base64);
      delays = timeoutSpy.mock.calls.map(call => call[1]);
    } finally {
      timeoutSpy.mockRestore();
    }

    expect(delays.some(delay => delay === 0)).toBe(true);
  });

  it('yields between base64 encode chunks of large payloads', async () => {
    const extra = Buffer.alloc(700_000, 0x62);
    const fast = writeRgbPng({
      extraChunks: [pngChunk('tEXt', extra)],
      level: 0,
      size: { height: 32, width: 32 },
    });
    const base64 = Buffer.from(fast).toString('base64');
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const nativeBtoa = globalThis.btoa;
    const yieldsAtBtoa: number[] = [];
    const timerStateAtBtoa: boolean[] = [];
    let timerRan = false;
    let yieldCount = 0;
    const btoaSpy = vi.fn((input: string) => {
      yieldsAtBtoa.push(timeoutSpy.mock.calls.length);
      timerStateAtBtoa.push(timerRan);

      return nativeBtoa(input);
    });

    btoaSpy.mockImplementationOnce((input: string) => {
      yieldsAtBtoa.push(timeoutSpy.mock.calls.length);
      timerStateAtBtoa.push(timerRan);
      setTimeout(() => {
        timerRan = true;
      }, 0);

      return nativeBtoa(input);
    });
    vi.stubGlobal('btoa', btoaSpy);

    try {
      await recompressPngBase64(base64);
      yieldCount = timeoutSpy.mock.calls.length;
    } finally {
      vi.unstubAllGlobals();
      timeoutSpy.mockRestore();
    }

    expect(yieldsAtBtoa.length).toBeGreaterThan(1);
    expect(new Set(yieldsAtBtoa).size).toBeGreaterThan(1);
    expect(timerStateAtBtoa.at(-1)).toBe(true);
    expect(yieldCount).toBeLessThanOrEqual(10);
  });

  it('yields while stripping whitespace from large payloads before decoding', async () => {
    const extra = Buffer.alloc(700_000, 0x62);
    const fast = writeRgbPng({
      extraChunks: [pngChunk('tEXt', extra)],
      level: 0,
      size: { height: 32, width: 32 },
    });
    const base64 = withBase64Whitespace(Buffer.from(fast).toString('base64'));
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const replaceSpy = vi.spyOn(String.prototype, 'replace');
    const nativeAtob = globalThis.atob;
    let yieldsBeforeFirstAtob = Number.POSITIVE_INFINITY;
    let timerRanBeforeFirstAtob = false;
    let timerRanAtFirstAtob = false;
    let timerRanAfterFirstAtob = false;
    const yieldsAtAtob: number[] = [];
    const timerStatesAfterFirstAtob: boolean[] = [];
    let strippedLengths: number[] = [];
    let yieldCount = 0;
    const atobSpy = vi.fn((input: string) => {
      yieldsBeforeFirstAtob = Math.min(yieldsBeforeFirstAtob, timeoutSpy.mock.calls.length);
      yieldsAtAtob.push(timeoutSpy.mock.calls.length);
      timerStatesAfterFirstAtob.push(timerRanAfterFirstAtob);

      return nativeAtob(input);
    });

    setTimeout(() => {
      timerRanBeforeFirstAtob = true;
    }, 0);

    atobSpy.mockImplementationOnce((input: string) => {
      yieldsBeforeFirstAtob = Math.min(yieldsBeforeFirstAtob, timeoutSpy.mock.calls.length);
      yieldsAtAtob.push(timeoutSpy.mock.calls.length);
      timerRanAtFirstAtob = timerRanBeforeFirstAtob;
      setTimeout(() => {
        timerRanAfterFirstAtob = true;
      }, 0);

      return nativeAtob(input);
    });
    vi.stubGlobal('atob', atobSpy);

    try {
      await recompressPngBase64(base64);
      yieldCount = timeoutSpy.mock.calls.length;
      strippedLengths = regexReplacementContextLengths(
        replaceSpy.mock.calls,
        replaceSpy.mock.contexts,
        '[\\t\\n\\f\\r ]+'
      );
    } finally {
      vi.unstubAllGlobals();
      timeoutSpy.mockRestore();
      replaceSpy.mockRestore();
    }

    expect(yieldCount).toBeLessThanOrEqual(14);
    expect([Number.isFinite(yieldsBeforeFirstAtob), yieldsBeforeFirstAtob > 0]).toStrictEqual([
      true,
      true,
    ]);
    expect([yieldsAtAtob.length > 1, new Set(yieldsAtAtob).size > 1]).toStrictEqual([true, true]);
    expect([
      timerRanAtFirstAtob,
      timerStatesAfterFirstAtob.includes(true),
      strippedLengths.length > 1,
    ]).toStrictEqual([true, true, true]);
    expect(Math.max(0, ...strippedLengths)).toBeLessThanOrEqual(65_536);
  });

  it('yields while checksumming large recompressed image data', async () => {
    const height = 900;
    const width = 900;
    const stride = width * 3 + 1;
    const scanlines = Buffer.alloc(stride * height);
    const header = Buffer.alloc(13);
    let seed = 1;

    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 2;

    for (let row = 0; row < height; row += 1) {
      for (let column = 1; column < stride; column += 1) {
        seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
        scanlines[row * stride + column] = seed >>> 26;
      }
    }

    const fast = new Uint8Array(
      Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', header),
        pngChunk('IDAT', deflateSync(scanlines, { level: 0 })),
        pngChunk('IEND', Buffer.alloc(0)),
      ])
    );
    const NativeCompressionStream = globalThis.CompressionStream;

    class SingleChunkCompressionStream {
      readonly readable: ReadableStream<Uint8Array>;
      readonly writable: WritableStream<BufferSource>;

      constructor(format: ConstructorParameters<typeof NativeCompressionStream>[0]) {
        const native = new NativeCompressionStream(format);
        const parts: Uint8Array[] = [];

        this.writable = native.writable;
        this.readable = native.readable.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            flush(controller) {
              const total = parts.reduce((sum, part) => sum + part.length, 0);
              const merged = new Uint8Array(total);
              let offset = 0;

              for (const part of parts) {
                merged.set(part, offset);
                offset += part.length;
              }

              controller.enqueue(merged);
            },
            transform(part) {
              parts.push(part);
            },
          })
        );
      }
    }

    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    let delayCount = 0;
    let recompressed = fast;

    vi.stubGlobal('CompressionStream', SingleChunkCompressionStream);

    try {
      recompressed = await recompressPng(fast);
      delayCount = timeoutSpy.mock.calls.length;
    } finally {
      vi.unstubAllGlobals();
      timeoutSpy.mockRestore();
    }

    const crcSummary = chunkCrcSummary(recompressed);

    expect([delayCount > 1, delayCount < 10]).toStrictEqual([true, true]);
    expectSameImage(recompressed, fast);
    expect(crcSummary.mismatchedCrcs).toBe(0);
    expect(crcSummary.idatSlices).toBeGreaterThan(1);
  });

  it('rejects malformed trailing padding on otherwise valid base64 PNGs', async () => {
    const fast = writeRgbPng({
      extraChunks: [pngChunk('tEXt', Buffer.alloc(2))],
      level: 0,
    });
    const valid = Buffer.from(fast).toString('base64');
    const malformed = valid.slice(0, -1);
    const whitespaceMalformed = `${malformed.slice(0, -1)}\n${malformed.slice(-1)}`;
    const excessivePadding = `${valid.slice(0, -4)}====`;

    expect(valid.endsWith('==')).toBe(true);
    expect(malformed.endsWith('=')).toBe(true);
    expect(whitespaceMalformed.replace(/\s/g, '')).toBe(malformed);
    expect(excessivePadding).toHaveLength(valid.length);
    expect(excessivePadding.endsWith('====')).toBe(true);

    const atobSpy = vi.spyOn(globalThis, 'atob');

    try {
      await expect(recompressPngBase64(malformed)).resolves.toBe(malformed);
      await expect(recompressPngBase64(whitespaceMalformed)).resolves.toBe(whitespaceMalformed);
      await expect(recompressPngBase64(excessivePadding)).resolves.toBe(excessivePadding);
      expect(atobSpy).not.toHaveBeenCalled();
      await expect(recompressPngBase64(valid)).resolves.not.toBe(valid);
    } finally {
      atobSpy.mockRestore();
    }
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
});
