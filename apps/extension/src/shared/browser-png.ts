/* eslint-disable max-lines -- PNG chunk inspection, re-deflate and base64 helpers share one byte-level contract. */
/**
 * Smaller screenshots with the same pixels. Chrome's screencast frames and its
 * canvas encoder deflate a PNG for speed (zlib level 0), which makes a page
 * screenshot about twice the bytes `Page.captureScreenshot` returns for the
 * same image. Re-deflating the image data at the default level keeps every
 * filtered scanline byte for byte, and every other chunk as it was, so only
 * the compression changes.
 */

export const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;
/** A chunk's length and type before its data, and its CRC after. */
const CHUNK_HEADER = 8;
const CHUNK_OVERHEAD = 12;
/** The four bytes "IDAT" read as a big-endian 32-bit integer. */
export const PNG_IDAT_TYPE = 0x49_44_41_54;
/** The four bytes "IHDR" read as a big-endian 32-bit integer. */
const IHDR_TYPE = 0x49_48_44_52;
/** The PNG header reads as 24 bytes: signature, chunk header, IHDR width and height. */
const PNG_HEADER_BASE64_LENGTH = 32;
const PNG_HEADER_BYTE_LENGTH = 24;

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

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_PAD = 61;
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

const crc32 = (bytes: Uint8Array): number => {
  let crc = CRC_ALL_ONES;

  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & BYTE_MASK] ?? 0) ^ (crc >>> 8);
  }

  return (crc ^ CRC_ALL_ONES) >>> 0;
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

/** One PNG chunk's byte range: its header, data, and CRC, and the type read as a big-endian integer. */
export interface PngChunk {
  readonly dataEnd: number;
  readonly dataStart: number;
  readonly end: number;
  readonly start: number;
  readonly type: number;
}

/** Validated chunk walk: `undefined` unless the bytes start with a PNG signature and contain complete chunks. */
export const readPngChunks = (png: Uint8Array): readonly PngChunk[] | undefined => {
  if (png.length < SIGNATURE.length || SIGNATURE.some((byte, index) => png[index] !== byte)) {
    return undefined;
  }

  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks: PngChunk[] = [];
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

    chunks.push({
      dataEnd: offset + CHUNK_HEADER + length,
      dataStart: offset + CHUNK_HEADER,
      end,
      start: offset,
      type: view.getUint32(offset + 4),
    });
    offset = end;
  }

  return chunks;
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
  const chunks = readPngChunks(png);

  if (chunks === undefined) {
    return undefined;
  }

  const data: Uint8Array<ArrayBuffer>[] = [];
  let firstStart = -1;
  let lastEnd = -1;

  for (const chunk of chunks) {
    if (chunk.type === PNG_IDAT_TYPE) {
      if (firstStart !== -1 && lastEnd !== chunk.start) {
        return undefined;
      }

      firstStart = firstStart === -1 ? chunk.start : firstStart;
      lastEnd = chunk.end;
      data.push(png.subarray(chunk.dataStart, chunk.dataEnd));
    }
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
export const pngIdatFlevel = (chunks: readonly Uint8Array[]): number => {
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

  if (image === undefined || pngIdatFlevel(image.idat) > MAX_SPEED_FLEVEL) {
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
    recompressed.set([73, 68, 65, 84], beforeLength + 4);

    for (const part of parts) {
      recompressed.set(part, offset);
      offset += part.length;
    }

    view.setUint32(dataEnd, crc32(recompressed.subarray(beforeLength + 4, dataEnd)));
    recompressed.set(image.after, dataEnd + 4);

    return recompressed;
  } catch {
    // Image data that does not inflate: keep the bytes as they are.
    return png;
  }
};

export const encodeBase64 = (bytes: Uint8Array): string => {
  const encoded = new Uint8Array(Math.ceil(bytes.length / 3) * 4);
  let output = 0;
  let index = 0;

  for (; index + 2 < bytes.length; index += 3) {
    const triple =
      ((bytes[index] ?? 0) << 16) | ((bytes[index + 1] ?? 0) << 8) | (bytes[index + 2] ?? 0);

    encoded[output] = BASE64_ENCODE_TABLE[(triple >>> 18) & 63] ?? 0;
    encoded[output + 1] = BASE64_ENCODE_TABLE[(triple >>> 12) & 63] ?? 0;
    encoded[output + 2] = BASE64_ENCODE_TABLE[(triple >>> 6) & 63] ?? 0;
    encoded[output + 3] = BASE64_ENCODE_TABLE[triple & 63] ?? 0;
    output += 4;
  }

  const remaining = bytes.length - index;

  if (remaining === 1) {
    const triple = (bytes[index] ?? 0) << 16;

    encoded[output] = BASE64_ENCODE_TABLE[(triple >>> 18) & 63] ?? 0;
    encoded[output + 1] = BASE64_ENCODE_TABLE[(triple >>> 12) & 63] ?? 0;
    encoded[output + 2] = BASE64_PAD;
    encoded[output + 3] = BASE64_PAD;
  } else if (remaining === 2) {
    const triple = ((bytes[index] ?? 0) << 16) | ((bytes[index + 1] ?? 0) << 8);

    encoded[output] = BASE64_ENCODE_TABLE[(triple >>> 18) & 63] ?? 0;
    encoded[output + 1] = BASE64_ENCODE_TABLE[(triple >>> 12) & 63] ?? 0;
    encoded[output + 2] = BASE64_ENCODE_TABLE[(triple >>> 6) & 63] ?? 0;
    encoded[output + 3] = BASE64_PAD;
  }

  return TEXT_DECODER.decode(encoded);
};

export const decodeBase64 = (base64: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.codePointAt(index) ?? 0;
  }

  return bytes;
};

const isBase64Whitespace = (code: number): boolean =>
  code === 9 || code === 10 || code === 12 || code === 13 || code === 32;

const readPngHeaderDimensions = (base64: string): { height: number; width: number } | null => {
  let headerBase64 = '';

  for (
    let index = 0;
    index < base64.length && headerBase64.length < PNG_HEADER_BASE64_LENGTH;
    index += 1
  ) {
    const code = base64.codePointAt(index) ?? 0;

    if (!isBase64Whitespace(code)) {
      headerBase64 += base64[index];
    }
  }

  if (headerBase64.length < PNG_HEADER_BASE64_LENGTH) {
    return null;
  }

  try {
    const bytes = decodeBase64(headerBase64);

    if (
      bytes.length < PNG_HEADER_BYTE_LENGTH ||
      SIGNATURE.some((byte, index) => bytes[index] !== byte)
    ) {
      return null;
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    if (view.getUint32(12) !== IHDR_TYPE) {
      return null;
    }

    const width = view.getUint32(16);
    const height = view.getUint32(20);

    return width === 0 || height === 0 ? null : { height, width };
  } catch {
    return null;
  }
};

/** Reads a base64 PNG's IHDR dimensions from its first 24 decoded bytes. */
export const parsePngDimensionsFromBase64 = (
  base64: string
): { height: number; width: number } | null => readPngHeaderDimensions(base64);

/** Reads the IHDR dimensions from a base64 PNG data URL without decoding the whole image. */
export const parsePngDimensions = (dataUrl: string): { height: number; width: number } | null =>
  dataUrl.startsWith(PNG_DATA_URL_PREFIX)
    ? parsePngDimensionsFromBase64(dataUrl.slice(PNG_DATA_URL_PREFIX.length))
    : null;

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

    if (type === PNG_IDAT_TYPE) {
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
    const png = decodeBase64(base64);
    const recompressed = await recompressPng(png);

    return recompressed === png ? base64 : encodeBase64(recompressed);
  } catch {
    // Not base64: there is nothing to re-encode.
    return base64;
  }
};
