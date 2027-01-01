/* eslint-disable max-lines -- PNG chunk inspection, re-deflate and base64 helpers share one byte-level contract. */
/**
 * Smaller screenshots with the same pixels. Chrome's screencast frames and its
 * canvas encoder deflate a PNG for speed (zlib level 0), which makes a page
 * screenshot about twice the bytes `Page.captureScreenshot` returns for the
 * same image. Re-deflating the image data at the default level keeps every
 * filtered scanline byte for byte, and every other chunk as it was, so only
 * the compression changes.
 */

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;
/** A chunk's length and type before its data, and its CRC after. */
const CHUNK_HEADER = 8;
const CHUNK_OVERHEAD = 12;
/** The four bytes "IDAT" read as a big-endian 32-bit integer. */
const IDAT_TYPE = 0x49_44_41_54;

/**
 * The zlib header's FLEVEL field (RFC 1950): 0 and 1 mark the fastest and fast
 * compressors, 2 the default and 3 the slowest. Chrome writes 0 for its
 * screencast frames and canvas encodes, and 2 for `Page.captureScreenshot`,
 * whose output is already as small as this re-deflate would make it.
 */
const MAX_SPEED_FLEVEL = 1;

const BYTE_MASK = 255;
/** The reflected CRC-32 polynomial PNG chunks use (0xEDB88320), and the all-ones register (0xFFFFFFFF). */
const CRC_POLYNOMIAL = 3_988_292_384;
const CRC_ALL_ONES = 4_294_967_295;

const IDAT_TYPE_BYTES = new Uint8Array([73, 68, 65, 84]);
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_PAD = 61;
const BASE64_WHITESPACE_PATTERN = /[\t\n\f\r ]/;
const isBase64Whitespace = (code: number): boolean =>
  code === 9 || code === 10 || code === 12 || code === 13 || code === 32;
/** Bounded base64 chunks so a multi-megabyte screenshot yields between slices. */
const BASE64_CHUNK_CHARS = 4 * 131_072;
const BASE64_CHUNK_BYTES = 3 * 131_072;
/** Bounded CRC-32 slices over streamed compressed image data. */
const CRC_SLICE_BYTES = 65_536;
const BASE64_ENCODE_TABLE = (() => {
  const table = new Uint8Array(BASE64_ALPHABET.length);

  for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
    table[index] = BASE64_ALPHABET.codePointAt(index) ?? 0;
  }

  return table;
})();
const BASE64_DECODE_TABLE = (() => {
  const table = new Int16Array(128).fill(-1);

  for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
    table[BASE64_ALPHABET.codePointAt(index) ?? 0] = index;
  }

  return table;
})();
const TEXT_DECODER = new TextDecoder();

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);

  for (let index = 0; index < 256; index += 1) {
    let value = index;

    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? CRC_POLYNOMIAL ^ (value >>> 1) : value >>> 1;
    }

    table[index] = value >>> 0;
  }

  return table;
})();

const crc32Update = (crc: number, bytes: Uint8Array): number => {
  let value = crc;

  for (let sliceStart = 0; sliceStart < bytes.length; sliceStart += CRC_SLICE_BYTES) {
    const sliceEnd = Math.min(bytes.length, sliceStart + CRC_SLICE_BYTES);

    for (let index = sliceStart; index < sliceEnd; index += 1) {
      value = (CRC_TABLE[(value ^ (bytes[index] ?? 0)) & BYTE_MASK] ?? 0) ^ (value >>> 8);
    }
  }

  return value;
};

interface RecompressedIdat {
  readonly chunks: Uint8Array<ArrayBuffer>[];
  readonly crc: number;
}

/** Inflates and re-deflates IDAT payload views in one pass, without materializing scanlines. */
const recompressIdat = async (
  chunks: readonly Uint8Array<ArrayBuffer>[]
): Promise<RecompressedIdat> => {
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }

      controller.close();
    },
  });
  const compressed: Uint8Array<ArrayBuffer>[] = [];
  const reader = source
    .pipeThrough(new DecompressionStream('deflate'))
    .pipeThrough(new CompressionStream('deflate'))
    .getReader();
  let crc = crc32Update(CRC_ALL_ONES, IDAT_TYPE_BYTES);

  const collect = async (): Promise<void> => {
    const { done, value } = await reader.read();

    if (done) {
      return;
    }

    compressed.push(value);
    crc = crc32Update(crc, value);
    await collect();
  };

  await collect();

  return { chunks: compressed, crc: (crc ^ CRC_ALL_ONES) >>> 0 };
};

/** Where a PNG's image data sits: the bytes before its IDAT chunks, its IDAT payloads, and the bytes after. */
interface PngImageData {
  readonly after: Uint8Array;
  readonly before: Uint8Array;
  readonly idat: readonly Uint8Array<ArrayBuffer>[];
}

/**
 * Splits a PNG around its image data. `undefined` for bytes that are not a
 * complete PNG, or whose IDAT chunks are missing or not consecutive (the PNG
 * specification requires them to be).
 */
const readImageData = (png: Uint8Array<ArrayBuffer>): PngImageData | undefined => {
  if (png.length < SIGNATURE.length || SIGNATURE.some((byte, index) => png[index] !== byte)) {
    return undefined;
  }

  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const data: Uint8Array<ArrayBuffer>[] = [];
  let firstStart = -1;
  let lastEnd = -1;
  let offset: number = SIGNATURE.length;

  while (offset < png.length) {
    if (offset + CHUNK_OVERHEAD > png.length) {
      return undefined;
    }

    const length = view.getUint32(offset);
    const end = offset + CHUNK_OVERHEAD + length;

    if (end > png.length) {
      return undefined;
    }

    if (view.getUint32(offset + 4) === IDAT_TYPE) {
      if (firstStart !== -1 && lastEnd !== offset) {
        return undefined;
      }

      firstStart = firstStart === -1 ? offset : firstStart;
      lastEnd = end;
      data.push(png.subarray(offset + CHUNK_HEADER, offset + CHUNK_HEADER + length));
    }

    offset = end;
  }

  return data.length === 0
    ? undefined
    : {
        after: png.subarray(lastEnd),
        before: png.subarray(0, firstStart),
        idat: data,
      };
};

/** The zlib FLEVEL of the IDAT stream: the top two bits of its second byte, across split chunks. */
const idatFlevel = (chunks: readonly Uint8Array<ArrayBuffer>[]): number => {
  let firstByte: number | undefined = undefined;

  for (const chunk of chunks) {
    if (chunk.length > 0) {
      if (firstByte === undefined) {
        if (chunk.length >= 2) {
          return (chunk[1] ?? 0) >>> 6;
        }

        firstByte = chunk[0] ?? 0;
      } else {
        return (chunk[0] ?? 0) >>> 6;
      }
    }
  }

  return 0;
};

/**
 * The same PNG in fewer bytes: when its image data was deflated for speed, it
 * is inflated and deflated again at the default level, and the smaller of the
 * two images is kept. Any other input is returned unchanged.
 */
export const recompressPng = async (
  png: Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> => {
  const image = readImageData(png);

  if (image === undefined || idatFlevel(image.idat) > MAX_SPEED_FLEVEL) {
    return png;
  }

  try {
    const { chunks: parts, crc } = await recompressIdat(image.idat);
    let dataLength = 0;

    for (const part of parts) {
      dataLength += part.length;
    }

    const beforeLength = image.before.length;
    const totalLength = beforeLength + CHUNK_OVERHEAD + dataLength + image.after.length;

    if (totalLength >= png.length) {
      return png;
    }

    const recompressed = new Uint8Array(totalLength);
    const view = new DataView(recompressed.buffer);
    const dataStart = beforeLength + CHUNK_HEADER;
    const dataEnd = dataStart + dataLength;
    let offset = dataStart;

    recompressed.set(image.before, 0);
    view.setUint32(beforeLength, dataLength);
    recompressed.set(IDAT_TYPE_BYTES, beforeLength + 4);

    for (const part of parts) {
      recompressed.set(part, offset);
      offset += part.length;
    }

    view.setUint32(dataEnd, crc);
    recompressed.set(image.after, dataEnd + 4);

    return recompressed;
  } catch {
    // Image data that does not inflate: keep the bytes as they are.
    return png;
  }
};

type Base64Uint8ArrayConstructor = Uint8ArrayConstructor & {
  fromBase64?: (
    input: string,
    options?: { lastChunkHandling?: 'loose' | 'stop-before-partial' | 'strict' }
  ) => Uint8Array<ArrayBuffer>;
};
type Base64Uint8Array = Uint8Array & { toBase64?: () => string };

const yieldToEventLoop = async (): Promise<void> => {
  const { scheduler } = globalThis as { scheduler?: { yield?: () => Promise<void> } };
  const schedulerYield = scheduler?.yield;

  if (schedulerYield !== undefined) {
    await schedulerYield();
    return;
  }

  const { setImmediate: immediate } = globalThis as {
    setImmediate?: (callback: () => void) => void;
  };

  if (immediate !== undefined) {
    // eslint-disable-next-line promise/avoid-new -- waiting for a macrotask has no promise-returning primitive.
    await new Promise<void>(resolve => {
      immediate(resolve);
    });
    return;
  }

  // eslint-disable-next-line promise/avoid-new -- waiting for a macrotask has no promise-returning primitive.
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
};

const decodeDenseBase64 = async (base64: string): Promise<Uint8Array<ArrayBuffer>> => {
  const { length } = base64;
  const firstPad = base64.indexOf('=');

  if (firstPad === -1) {
    if ((length & 3) === 1) {
      throw new Error('invalid base64 length');
    }
  } else if (
    (length & 3) !== 0 ||
    firstPad < length - 2 ||
    (firstPad === length - 2 && base64.codePointAt(length - 1) !== BASE64_PAD)
  ) {
    throw new Error('invalid base64 padding');
  }

  const bytes = new Uint8Array(Math.floor((length * 3) / 4));
  let output = 0;

  for (let chunkStart = 0; chunkStart < length; chunkStart += BASE64_CHUNK_CHARS) {
    const chunkEnd = Math.min(length, chunkStart + BASE64_CHUNK_CHARS);
    const binary = atob(base64.slice(chunkStart, chunkEnd));

    for (let index = 0; index < binary.length; index += 1) {
      bytes[output + index] = binary.codePointAt(index) ?? 0;
    }

    output += binary.length;

    if (chunkEnd < length) {
      // eslint-disable-next-line no-await-in-loop -- bounded chunks must yield between slices to keep the worker responsive.
      await yieldToEventLoop();
    }
  }

  return output === bytes.length ? bytes : bytes.subarray(0, output);
};

const decodeWhitespaceBase64 = async (base64: string): Promise<Uint8Array<ArrayBuffer>> => {
  const bytes = new Uint8Array(Math.floor((base64.length * 3) / 4));
  let output = 0;
  let bitBuffer = 0;
  let bitCount = 0;
  let symbolCount = 0;
  let padding = 0;

  for (let chunkStart = 0; chunkStart < base64.length; chunkStart += BASE64_CHUNK_CHARS) {
    const chunkEnd = Math.min(base64.length, chunkStart + BASE64_CHUNK_CHARS);

    for (let index = chunkStart; index < chunkEnd; index += 1) {
      const code = base64.codePointAt(index) ?? 0;

      if (isBase64Whitespace(code)) {
        // eslint-disable-next-line no-continue -- whitespace is skipped while scanning the stream.
        continue;
      }

      if (padding > 0) {
        if (code === BASE64_PAD && padding === 1 && (symbolCount & 3) === 2) {
          padding = 2;
          // eslint-disable-next-line no-continue -- the second padding symbol ends the stream.
          continue;
        }

        throw new Error('invalid base64 padding');
      }

      if (code === BASE64_PAD) {
        const position = symbolCount & 3;

        if (position === 2) {
          padding = 1;
          // eslint-disable-next-line no-continue -- padding is validated after the scan completes.
          continue;
        }

        if (position === 3) {
          padding = 2;
          // eslint-disable-next-line no-continue -- padding is validated after the scan completes.
          continue;
        }

        throw new Error('invalid base64 padding');
      }

      if (code >= BASE64_DECODE_TABLE.length) {
        throw new Error('invalid base64 character');
      }

      const value = BASE64_DECODE_TABLE[code] ?? -1;

      if (value < 0) {
        throw new Error('invalid base64 character');
      }

      bitBuffer = (bitBuffer << 6) | value;
      bitCount += 6;
      symbolCount += 1;

      if (bitCount >= 8) {
        bitCount -= 8;
        bytes[output] = (bitBuffer >>> bitCount) & BYTE_MASK;
        output += 1;
        bitBuffer &= (1 << bitCount) - 1;
      }
    }

    if (chunkEnd < base64.length) {
      // eslint-disable-next-line no-await-in-loop -- bounded chunks must yield between slices to keep the worker responsive.
      await yieldToEventLoop();
    }
  }

  if (padding === 1 || (padding === 0 && (symbolCount & 3) === 1)) {
    throw new Error('invalid base64 length');
  }

  return output === bytes.length ? bytes : bytes.subarray(0, output);
};

const encodeBase64Chunked = async (bytes: Uint8Array): Promise<string> => {
  if (bytes.length === 0) {
    return '';
  }

  const scratch = new Uint8Array(Math.ceil(Math.min(bytes.length, BASE64_CHUNK_BYTES) / 3) * 4);
  const pieces: string[] = [];

  for (let start = 0; start < bytes.length;) {
    const chunkEnd = Math.min(bytes.length, start + BASE64_CHUNK_BYTES);
    const completeEnd = chunkEnd - ((chunkEnd - start) % 3);
    let output = 0;
    let index = start;

    for (; index < completeEnd; index += 3) {
      const triple =
        ((bytes[index] ?? 0) << 16) | ((bytes[index + 1] ?? 0) << 8) | (bytes[index + 2] ?? 0);

      scratch[output] = BASE64_ENCODE_TABLE[(triple >>> 18) & 63] ?? 0;
      scratch[output + 1] = BASE64_ENCODE_TABLE[(triple >>> 12) & 63] ?? 0;
      scratch[output + 2] = BASE64_ENCODE_TABLE[(triple >>> 6) & 63] ?? 0;
      scratch[output + 3] = BASE64_ENCODE_TABLE[triple & 63] ?? 0;
      output += 4;
    }

    const remaining = chunkEnd - index;

    if (remaining === 1) {
      const triple = (bytes[index] ?? 0) << 16;

      scratch[output] = BASE64_ENCODE_TABLE[(triple >>> 18) & 63] ?? 0;
      scratch[output + 1] = BASE64_ENCODE_TABLE[(triple >>> 12) & 63] ?? 0;
      scratch[output + 2] = BASE64_PAD;
      scratch[output + 3] = BASE64_PAD;
      output += 4;
    } else if (remaining === 2) {
      const triple = ((bytes[index] ?? 0) << 16) | ((bytes[index + 1] ?? 0) << 8);

      scratch[output] = BASE64_ENCODE_TABLE[(triple >>> 18) & 63] ?? 0;
      scratch[output + 1] = BASE64_ENCODE_TABLE[(triple >>> 12) & 63] ?? 0;
      scratch[output + 2] = BASE64_ENCODE_TABLE[(triple >>> 6) & 63] ?? 0;
      scratch[output + 3] = BASE64_PAD;
      output += 4;
    }

    pieces.push(
      TEXT_DECODER.decode(output === scratch.length ? scratch : scratch.subarray(0, output))
    );
    start = chunkEnd;

    if (start < bytes.length) {
      // eslint-disable-next-line no-await-in-loop -- bounded chunks must yield between slices to keep the worker responsive.
      await yieldToEventLoop();
    }
  }

  return pieces.join('');
};

const encodeBase64 = (bytes: Uint8Array): string | Promise<string> => {
  const base64Bytes = bytes as Base64Uint8Array;

  if (base64Bytes.toBase64 !== undefined) {
    return base64Bytes.toBase64();
  }

  return encodeBase64Chunked(bytes);
};

const decodeBase64 = (
  base64: string
): Uint8Array<ArrayBuffer> | Promise<Uint8Array<ArrayBuffer>> => {
  const base64Constructor = Uint8Array as Base64Uint8ArrayConstructor;
  const hasWhitespace = BASE64_WHITESPACE_PATTERN.test(base64);

  if (base64Constructor.fromBase64 !== undefined && !hasWhitespace) {
    return base64Constructor.fromBase64(base64, { lastChunkHandling: 'loose' });
  }

  return hasWhitespace ? decodeWhitespaceBase64(base64) : decodeDenseBase64(base64);
};

/** Reads decoded bytes lazily from the start of a base64 string, without allocating the image. */
const createBase64Reader = (base64: string) => {
  let charIndex = 0;
  let bitBuffer = 0;
  let bitCount = 0;

  const nextSextet = (): number | undefined => {
    while (charIndex < base64.length) {
      const code = base64.codePointAt(charIndex) ?? 0;

      charIndex += 1;

      if (!isBase64Whitespace(code)) {
        if (code === BASE64_PAD || code >= BASE64_DECODE_TABLE.length) {
          return undefined;
        }

        const value = BASE64_DECODE_TABLE[code] ?? -1;

        return value === -1 ? undefined : value;
      }
    }

    return undefined;
  };

  const readByte = (): number | undefined => {
    while (bitCount < 8) {
      const sextet = nextSextet();

      if (sextet === undefined) {
        return undefined;
      }

      bitBuffer = (bitBuffer << 6) | sextet;
      bitCount += 6;
    }

    bitCount -= 8;
    const byte = (bitBuffer >>> bitCount) & BYTE_MASK;

    bitBuffer &= (1 << bitCount) - 1;

    return byte;
  };

  const readUint32 = (): number | undefined => {
    const first = readByte();
    const second = readByte();
    const third = readByte();
    const fourth = readByte();

    if (
      first === undefined ||
      second === undefined ||
      third === undefined ||
      fourth === undefined
    ) {
      return undefined;
    }

    return ((first << 24) | (second << 16) | (third << 8) | fourth) >>> 0;
  };

  return {
    readByte,
    readUint32,
    skip: (count: number): void => {
      for (let index = 0; index < count; index += 1) {
        readByte();
      }
    },
  };
};

/** Whether a base64 PNG starts with a PNG signature and a speed-compressed IDAT stream, without decoding all of it. */
const isSpeedCompressedBase64Png = (base64: string): boolean => {
  // Any valid base64 decodes to at most this many bytes; whitespace and padding only make it smaller.
  const maxBytes = Math.floor((base64.length * 3) / 4);

  if (maxBytes < SIGNATURE.length) {
    return false;
  }

  const reader = createBase64Reader(base64);

  for (const expected of SIGNATURE) {
    if (reader.readByte() !== expected) {
      return false;
    }
  }

  let offset: number = SIGNATURE.length;
  let firstByte: number | undefined = undefined;

  while (offset < maxBytes) {
    if (offset + CHUNK_OVERHEAD > maxBytes) {
      return false;
    }

    const length = reader.readUint32();
    const type = reader.readUint32();

    if (length === undefined || type === undefined) {
      return false;
    }

    const end = offset + CHUNK_OVERHEAD + length;

    if (end > maxBytes) {
      return false;
    }

    if (type === IDAT_TYPE) {
      const needed = Math.min(length, firstByte === undefined ? 2 : 1);

      for (let index = 0; index < needed; index += 1) {
        const byte = reader.readByte();

        if (byte === undefined) {
          return false;
        }

        if (firstByte === undefined) {
          firstByte = byte;
        } else {
          return byte >>> 6 <= MAX_SPEED_FLEVEL;
        }
      }

      reader.skip(length - needed + 4);
    } else {
      reader.skip(length + 4);
    }

    offset = end;
  }

  return false;
};

/** `recompressPng` for a base64 PNG, the form CDP returns; anything it cannot read comes back unchanged. */
export const recompressPngBase64 = async (base64: string): Promise<string> => {
  if (!isSpeedCompressedBase64Png(base64)) {
    return base64;
  }

  try {
    const png = await decodeBase64(base64);
    const recompressed = await recompressPng(png);

    return recompressed === png ? base64 : await encodeBase64(recompressed);
  } catch {
    // Not base64: there is nothing to re-encode.
    return base64;
  }
};
