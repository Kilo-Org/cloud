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
/** Whole 3-byte groups so every native btoa chunk but the last encodes without partial trailing groups. */
const BASE64_CHUNK_BYTES = 3 * 16_384;
/** Whole 4-character groups of the compact base64, matching BASE64_CHUNK_BYTES decoded bytes. */
const BASE64_CHUNK_CHARS = 65_536;
/** Piece size for converting bytes to a binary string without large argument spreads. */
const BINARY_STRING_PIECE_CHARS = 2048;
/** Bytes processed synchronously before yielding a macrotask to the worker event loop. */
const YIELD_BYTE_BUDGET = 512 * 1024;
/** Bytes of each compressed IDAT chunk folded into the checksum before yielding. */
const CRC_SLICE_BYTES = 32 * 1024;

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_PAD = 61;
const BASE64_DECODE_TABLE = (() => {
  const table = new Int16Array(128).fill(-1);

  for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
    table[BASE64_ALPHABET.codePointAt(index) ?? 0] = index;
  }

  return table;
})();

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

const updateCrc32 = (
  initial: number,
  bytes: Uint8Array,
  range?: { readonly end: number; readonly start: number }
): number => {
  let crc = initial;
  const start = range?.start ?? 0;
  const end = range?.end ?? bytes.length;

  for (let index = start; index < end; index += 1) {
    crc = (CRC_TABLE[(crc ^ (bytes[index] ?? 0)) & BYTE_MASK] ?? 0) ^ (crc >>> 8);
  }

  return crc;
};

const yieldToMacrotask = async (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();

  setTimeout(resolve, 0);
  await promise;
};

/** Tracks bytes handled synchronously and reports when the budget asks for a macrotask yield. */
const createByteBudget = () => {
  let pending = 0;

  return (bytes: number): boolean => {
    pending += bytes;

    if (pending < YIELD_BYTE_BUDGET) {
      return false;
    }

    pending = 0;

    return true;
  };
};

/** Inflates and re-deflates IDAT payload views in one pass, without materializing scanlines. */
const recompressIdat = async (
  chunks: readonly Uint8Array<ArrayBuffer>[]
): Promise<Uint8Array<ArrayBuffer>[]> => {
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

  const collect = async (): Promise<void> => {
    const { done, value } = await reader.read();

    if (done) {
      return;
    }

    compressed.push(value);
    await collect();
  };

  await collect();

  return compressed;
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
    const parts = await recompressIdat(image.idat);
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

    let crc = updateCrc32(CRC_ALL_ONES, IDAT_TYPE_BYTES);
    const consume = createByteBudget();

    for (const part of parts) {
      recompressed.set(part, offset);
      offset += part.length;

      for (let start = 0; start < part.length; start += CRC_SLICE_BYTES) {
        const end = Math.min(start + CRC_SLICE_BYTES, part.length);

        crc = updateCrc32(crc, part, { end, start });

        if (consume(end - start)) {
          // eslint-disable-next-line no-await-in-loop -- Yield on a bounded byte budget so the worker stays responsive.
          await yieldToMacrotask();
        }
      }
    }

    view.setUint32(dataEnd, (crc ^ CRC_ALL_ONES) >>> 0);
    recompressed.set(image.after, dataEnd + 4);

    return recompressed;
  } catch {
    // Image data that does not inflate: keep the bytes as they are.
    return png;
  }
};

const encodeBase64 = async (bytes: Uint8Array): Promise<string> => {
  const encoded: string[] = [];
  const consume = createByteBudget();

  for (let start = 0; start < bytes.length; start += BASE64_CHUNK_BYTES) {
    const end = Math.min(start + BASE64_CHUNK_BYTES, bytes.length);
    const binaryParts: string[] = [];

    for (let offset = start; offset < end; offset += BINARY_STRING_PIECE_CHARS) {
      const pieceEnd = Math.min(offset + BINARY_STRING_PIECE_CHARS, end);

      binaryParts.push(String.fromCodePoint(...bytes.subarray(offset, pieceEnd)));
    }

    encoded.push(btoa(binaryParts.join('')));

    if (consume(end - start)) {
      // eslint-disable-next-line no-await-in-loop -- Yield on a bounded byte budget so the worker stays responsive.
      await yieldToMacrotask();
    }
  }

  return encoded.join('');
};

const decodeBase64 = async (base64: string): Promise<Uint8Array<ArrayBuffer>> => {
  const consume = createByteBudget();
  let compactLength = 0;
  let trailingPadding = 0;

  // Count compact characters and inspect trailing padding in bounded slices.
  // Whitespace stripping stays within the yield budget too.
  for (let start = 0; start < base64.length; start += BASE64_CHUNK_CHARS) {
    const end = Math.min(start + BASE64_CHUNK_CHARS, base64.length);

    for (let index = start; index < end; index += 1) {
      // eslint-disable-next-line unicorn/prefer-code-point -- Inspects UTF-16 code units so malformed non-ASCII input is counted as-is.
      const code = base64.charCodeAt(index);

      if (!isBase64Whitespace(code)) {
        trailingPadding = code === BASE64_PAD ? trailingPadding + 1 : 0;
        compactLength += 1;
      }
    }

    if (consume(end - start)) {
      // eslint-disable-next-line no-await-in-loop -- Yield on a bounded byte budget so the worker stays responsive.
      await yieldToMacrotask();
    }
  }

  const remainder = compactLength % 4;

  if (remainder === 1) {
    throw new RangeError('invalid base64 length');
  }

  let padding = 0;

  if (trailingPadding > 0) {
    // Padding is only valid on a complete group and at most two characters long.
    // An unpadded remainder is padded below instead of borrowing input padding.
    if (trailingPadding > 2 || remainder !== 0) {
      throw new RangeError('invalid base64 padding');
    }

    padding = trailingPadding;
  }

  const bytes = new Uint8Array(Math.floor((compactLength * 3) / 4) - padding);
  let output = 0;
  let pending = '';

  const decodeChunk = (chunk: string, isFinal: boolean): void => {
    const binary = atob(isFinal && remainder !== 0 ? chunk + '='.repeat(4 - remainder) : chunk);

    if (output + binary.length > bytes.length) {
      throw new RangeError('invalid base64 length');
    }

    const view = bytes.subarray(output, output + binary.length);

    for (let index = 0; index < binary.length; index += 1) {
      // eslint-disable-next-line unicorn/prefer-code-point -- atob returns a Latin-1 binary string of single-byte code units.
      view[index] = binary.charCodeAt(index);
    }

    output += binary.length;
  };

  // Strip whitespace and decode in bounded slices instead of compacting.
  // The entire payload is never materialized up front.
  for (let start = 0; start < base64.length; start += BASE64_CHUNK_CHARS) {
    const end = Math.min(start + BASE64_CHUNK_CHARS, base64.length);

    pending += base64.slice(start, end).replace(/[\t\n\f\r ]+/g, '');

    while (pending.length >= BASE64_CHUNK_CHARS) {
      const chunk = pending.slice(0, BASE64_CHUNK_CHARS);

      pending = pending.slice(BASE64_CHUNK_CHARS);
      decodeChunk(chunk, false);
    }

    if (consume(end - start)) {
      // eslint-disable-next-line no-await-in-loop -- Yield on a bounded byte budget so the worker stays responsive.
      await yieldToMacrotask();
    }
  }

  if (pending.length > 0) {
    decodeChunk(pending, true);
  }

  if (output !== bytes.length) {
    throw new RangeError('invalid base64 length');
  }

  return bytes;
};

const isBase64Whitespace = (code: number): boolean =>
  code === 9 || code === 10 || code === 12 || code === 13 || code === 32;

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
