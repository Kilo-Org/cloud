import { APP_URL } from '@kilocode/web-shared/lib/constants';

export const ALLOWED_AVATAR_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type AllowedAvatarContentType = (typeof ALLOWED_AVATAR_CONTENT_TYPES)[number];

export const MAX_AVATAR_BYTES = 128 * 1024;
export const MAX_AVATAR_BASE64_LENGTH = 200_000;
export const MIN_AVATAR_DIMENSION = 16;
export const MAX_AVATAR_DIMENSION = 1024;

const ALLOWED_CONTENT_TYPE_SET: ReadonlySet<string> = new Set(ALLOWED_AVATAR_CONTENT_TYPES);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const MANAGED_AVATAR_PATH_RE =
  /^\/api\/avatars\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const PRODUCTION_APP_ORIGIN = 'https://app.kilo.ai';

export type ValidatedAvatar = {
  contentType: AllowedAvatarContentType;
  dataBase64: string;
  bytes: Buffer;
  sizeBytes: number;
  width: number;
  height: number;
};

export type AvatarValidationResult =
  | { ok: true; value: ValidatedAvatar }
  | { ok: false; error: string };

export function isAllowedAvatarContentType(value: unknown): value is AllowedAvatarContentType {
  return typeof value === 'string' && ALLOWED_CONTENT_TYPE_SET.has(value);
}

export function isValidAvatarId(id: string): boolean {
  return UUID_RE.test(id);
}

function decodeStrictBase64(raw: string): { normalized: string; bytes: Buffer } | null {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_AVATAR_BASE64_LENGTH ||
    trimmed.length % 4 !== 0 ||
    !STRICT_BASE64_RE.test(trimmed)
  ) {
    return null;
  }

  const bytes = Buffer.from(trimmed, 'base64');
  if (bytes.length === 0 || bytes.toString('base64') !== trimmed) {
    return null;
  }

  return { normalized: trimmed, bytes };
}

type DetectedImage = {
  contentType: AllowedAvatarContentType;
  width: number;
  height: number;
};

function isAsciiAlpha(byte: number | undefined): boolean {
  return byte !== undefined && ((byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a));
}

function parsePng(bytes: Buffer): DetectedImage | null {
  if (bytes.length < 33) return null;
  const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < pngSignature.length; i++) {
    if (bytes[i] !== pngSignature[i]) return null;
  }

  let offset = 8;
  let width: number | null = null;
  let height: number | null = null;
  let seenIdat = false;

  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) return null;

    const chunkLength = bytes.readUInt32BE(offset);
    if (chunkLength > 0x7fffffff || offset + 12 + chunkLength > bytes.length) {
      return null;
    }

    if (
      !isAsciiAlpha(bytes[offset + 4]) ||
      !isAsciiAlpha(bytes[offset + 5]) ||
      !isAsciiAlpha(bytes[offset + 6]) ||
      !isAsciiAlpha(bytes[offset + 7])
    ) {
      return null;
    }

    const chunkType = bytes.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;

    if (offset === 8) {
      if (chunkType !== 'IHDR' || chunkLength !== 13) return null;
      width = bytes.readUInt32BE(dataStart);
      height = bytes.readUInt32BE(dataStart + 4);
    } else if (chunkType === 'IHDR') {
      return null;
    } else if (chunkType === 'IDAT') {
      if (chunkLength > 0) seenIdat = true;
    } else if (chunkType === 'IEND') {
      if (chunkLength !== 0) return null;
      offset += 12;
      if (offset !== bytes.length || !seenIdat || width === null || height === null) {
        return null;
      }
      return {
        contentType: 'image/png',
        width,
        height,
      };
    }

    offset += 12 + chunkLength;
  }

  return null;
}

function isJpegSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function parseJpeg(bytes: Buffer): DetectedImage | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }

  let offset = 2;
  let dimensions: { width: number; height: number } | null = null;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) return null;

    const marker = bytes[offset];
    offset += 1;
    if (marker === undefined || marker === 0x00 || marker === 0xd8) {
      return null;
    }

    if (marker === 0xd9) {
      if (offset !== bytes.length || !dimensions) return null;
      return {
        contentType: 'image/jpeg',
        width: dimensions.width,
        height: dimensions.height,
      };
    }

    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }

    if (offset + 2 > bytes.length) return null;
    const segmentLength = bytes.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return null;

    if (isJpegSofMarker(marker)) {
      if (segmentLength < 8) return null;
      if (!dimensions) {
        const height = bytes.readUInt16BE(offset + 3);
        const width = bytes.readUInt16BE(offset + 5);
        dimensions = { width, height };
      }
      offset += segmentLength;
      continue;
    }

    offset += segmentLength;

    if (marker === 0xda) {
      let foundNextMarker = false;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        let next = offset + 1;
        while (next < bytes.length && bytes[next] === 0xff) {
          next += 1;
        }
        if (next >= bytes.length) return null;
        const scanMarker = bytes[next];
        if (scanMarker === 0x00) {
          if (next !== offset + 1) return null;
          offset = next + 1;
          continue;
        }
        if (scanMarker !== undefined && scanMarker >= 0xd0 && scanMarker <= 0xd7) {
          offset = next + 1;
          continue;
        }
        foundNextMarker = true;
        break;
      }
      if (!foundNextMarker) return null;
    }
  }

  return null;
}

function parseWebpVp8Chunk(
  bytes: Buffer,
  dataStart: number,
  chunkSize: number
): { width: number; height: number } | null {
  if (chunkSize < 10 || dataStart + chunkSize > bytes.length) return null;
  const frameTag0 = bytes[dataStart];
  if (frameTag0 === undefined || (frameTag0 & 0x01) !== 0) return null;
  if (
    bytes[dataStart + 3] !== 0x9d ||
    bytes[dataStart + 4] !== 0x01 ||
    bytes[dataStart + 5] !== 0x2a
  ) {
    return null;
  }

  return {
    width: bytes.readUInt16LE(dataStart + 6) & 0x3fff,
    height: bytes.readUInt16LE(dataStart + 8) & 0x3fff,
  };
}

function parseWebpVp8LChunk(
  bytes: Buffer,
  dataStart: number,
  chunkSize: number
): { width: number; height: number } | null {
  if (chunkSize < 5 || dataStart + chunkSize > bytes.length) return null;
  if (bytes[dataStart] !== 0x2f) return null;
  const bits = bytes.readUInt32LE(dataStart + 1);
  return {
    width: (bits & 0x3fff) + 1,
    height: ((bits >>> 14) & 0x3fff) + 1,
  };
}

function advanceRiffChunk(bytes: Buffer, dataStart: number, chunkSize: number): number | null {
  const payloadEnd = dataStart + chunkSize;
  if (payloadEnd > bytes.length) return null;
  if (chunkSize % 2 === 0) return payloadEnd;
  if (payloadEnd === bytes.length) return payloadEnd;
  if (bytes[payloadEnd] !== 0x00) return null;
  return payloadEnd + 1;
}

function parseWebp(bytes: Buffer): DetectedImage | null {
  if (bytes.length < 20) return null;
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') {
    return null;
  }

  const riffSize = bytes.readUInt32LE(4);
  if (riffSize < 12 || riffSize + 8 !== bytes.length) return null;

  const chunkType = bytes.toString('ascii', 12, 16);
  const chunkSize = bytes.readUInt32LE(16);
  const nextOffset = advanceRiffChunk(bytes, 20, chunkSize);
  if (nextOffset === null) return null;

  if (chunkType === 'VP8 ') {
    if (nextOffset !== bytes.length) return null;
    const dims = parseWebpVp8Chunk(bytes, 20, chunkSize);
    if (!dims) return null;
    return { contentType: 'image/webp', width: dims.width, height: dims.height };
  }

  if (chunkType === 'VP8L') {
    if (nextOffset !== bytes.length) return null;
    const dims = parseWebpVp8LChunk(bytes, 20, chunkSize);
    if (!dims) return null;
    return { contentType: 'image/webp', width: dims.width, height: dims.height };
  }

  if (chunkType === 'VP8X') {
    if (chunkSize !== 10 || nextOffset > bytes.length) return null;
    const b24 = bytes[24];
    const b25 = bytes[25];
    const b26 = bytes[26];
    const b27 = bytes[27];
    const b28 = bytes[28];
    const b29 = bytes[29];
    if (
      b24 === undefined ||
      b25 === undefined ||
      b26 === undefined ||
      b27 === undefined ||
      b28 === undefined ||
      b29 === undefined
    ) {
      return null;
    }

    const width = 1 + (b24 | (b25 << 8) | (b26 << 16));
    const height = 1 + (b27 | (b28 << 8) | (b29 << 16));

    let offset = nextOffset;
    let hasImagePayload = false;

    while (offset < bytes.length) {
      if (offset + 8 > bytes.length) return null;
      const subType = bytes.toString('ascii', offset, offset + 4);
      const subSize = bytes.readUInt32LE(offset + 4);
      const subDataStart = offset + 8;
      const subNextOffset = advanceRiffChunk(bytes, subDataStart, subSize);
      if (subNextOffset === null) return null;

      if (subType === 'VP8 ') {
        const frame = parseWebpVp8Chunk(bytes, subDataStart, subSize);
        if (!frame || frame.width !== width || frame.height !== height) return null;
        hasImagePayload = true;
      } else if (subType === 'VP8L') {
        const frame = parseWebpVp8LChunk(bytes, subDataStart, subSize);
        if (!frame || frame.width !== width || frame.height !== height) return null;
        hasImagePayload = true;
      }

      offset = subNextOffset;
    }

    if (!hasImagePayload) return null;

    return {
      contentType: 'image/webp',
      width,
      height,
    };
  }

  return null;
}

function detectImage(bytes: Buffer): DetectedImage | null {
  return parsePng(bytes) ?? parseJpeg(bytes) ?? parseWebp(bytes);
}

export function validateAvatarUpload(dataBase64: string): AvatarValidationResult {
  const decoded = decodeStrictBase64(dataBase64);
  if (!decoded) {
    return { ok: false, error: 'Invalid avatar image data.' };
  }

  if (decoded.bytes.length > MAX_AVATAR_BYTES) {
    return {
      ok: false,
      error: `Avatar image must be ${MAX_AVATAR_BYTES / 1024} KiB or smaller.`,
    };
  }

  const detected = detectImage(decoded.bytes);
  if (!detected) {
    return { ok: false, error: 'Avatar must be a valid PNG, JPEG, or WebP image.' };
  }

  if (
    detected.width < MIN_AVATAR_DIMENSION ||
    detected.width > MAX_AVATAR_DIMENSION ||
    detected.height < MIN_AVATAR_DIMENSION ||
    detected.height > MAX_AVATAR_DIMENSION
  ) {
    return {
      ok: false,
      error: `Avatar dimensions must be between ${MIN_AVATAR_DIMENSION} and ${MAX_AVATAR_DIMENSION} pixels.`,
    };
  }

  return {
    ok: true,
    value: {
      contentType: detected.contentType,
      dataBase64: decoded.normalized,
      bytes: decoded.bytes,
      sizeBytes: decoded.bytes.length,
      width: detected.width,
      height: detected.height,
    },
  };
}

export function buildManagedAvatarUrl(avatarId: string, appUrl: string = APP_URL): string {
  if (!isValidAvatarId(avatarId)) {
    throw new Error('Invalid avatar ID');
  }
  const origin = new URL(appUrl).origin;
  return `${origin}/api/avatars/${avatarId}`;
}

export function extractManagedAvatarId(
  url: string | null | undefined,
  appUrl: string = APP_URL
): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash) {
      return null;
    }
    const configuredOrigin = new URL(appUrl).origin;
    if (parsed.origin !== configuredOrigin && parsed.origin !== PRODUCTION_APP_ORIGIN) {
      return null;
    }
    const match = MANAGED_AVATAR_PATH_RE.exec(parsed.pathname);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export function isManagedAvatarUrl(
  url: string | null | undefined,
  appUrl: string = APP_URL
): boolean {
  return extractManagedAvatarId(url, appUrl) !== null;
}
