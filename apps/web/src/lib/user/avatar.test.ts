import { describe, expect, it } from '@jest/globals';
import {
  buildManagedAvatarUrl,
  extractManagedAvatarId,
  isAllowedAvatarContentType,
  isManagedAvatarUrl,
  isValidAvatarId,
  MAX_AVATAR_BYTES,
  validateAvatarUpload,
} from './avatar';
import { validHttpsImageUrl } from './profile-image-url';

function makePngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  // 4-byte CRC slot at the end (left zeroed for structural parser tests).
  return chunk;
}

function makePng(width: number, height: number, extraIdatBytes = 0): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // RGBA
  const ihdr = makePngChunk('IHDR', ihdrData);
  const idat = makePngChunk('IDAT', Buffer.alloc(1 + extraIdatBytes, 0x78));
  const iend = makePngChunk('IEND', Buffer.alloc(0));
  return Buffer.concat([signature, ihdr, idat, iend]);
}

function makeJpeg(width: number, height: number, sofMarker = 0xc0): Buffer {
  // SOI + APP0 (empty) + SOF + SOS + entropy bytes (with stuffed 0xFF 0x00 and RST0) + EOI
  const buf = Buffer.alloc(2 + 4 + 11 + 10 + 5 + 2);
  let offset = 0;
  // SOI
  buf[offset++] = 0xff;
  buf[offset++] = 0xd8;
  // APP0 (length 2 = just length bytes)
  buf[offset++] = 0xff;
  buf[offset++] = 0xe0;
  buf.writeUInt16BE(2, offset);
  offset += 2;
  // SOF
  buf[offset++] = 0xff;
  buf[offset++] = sofMarker;
  buf.writeUInt16BE(9, offset);
  offset += 2;
  buf[offset++] = 8; // precision
  buf.writeUInt16BE(height, offset);
  offset += 2;
  buf.writeUInt16BE(width, offset);
  offset += 2;
  buf[offset++] = 3; // components
  buf[offset++] = 1;
  // SOS (header length 8)
  buf[offset++] = 0xff;
  buf[offset++] = 0xda;
  buf.writeUInt16BE(8, offset);
  offset += 2;
  offset += 6;
  // Entropy-coded scan data with byte-stuffed 0xFF 0x00 and restart marker 0xFF 0xD0
  buf[offset++] = 0x12;
  buf[offset++] = 0xff;
  buf[offset++] = 0x00;
  buf[offset++] = 0xff;
  buf[offset++] = 0xd0;
  // EOI
  buf[offset++] = 0xff;
  buf[offset++] = 0xd9;
  return buf;
}

function makeWebpVp8(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8 ', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  buf[20] = 0x00; // keyframe
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width & 0x3fff, 26);
  buf.writeUInt16LE(height & 0x3fff, 28);
  return buf;
}

function makeWebpVp8L(width: number, height: number): Buffer {
  const buf = Buffer.alloc(26);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8L', 12, 'ascii');
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(bits >>> 0, 21);
  buf[25] = 0x00; // RIFF even-byte padding for odd chunk size
  return buf;
}

function makeWebpVp8X(
  width: number,
  height: number,
  includePayload = true,
  frameOptions?: { codec?: 'VP8 ' | 'VP8L'; width?: number; height?: number }
): Buffer {
  const vp8xPayload = Buffer.alloc(10);
  const w = width - 1;
  const h = height - 1;
  vp8xPayload[4] = w & 0xff;
  vp8xPayload[5] = (w >> 8) & 0xff;
  vp8xPayload[6] = (w >> 16) & 0xff;
  vp8xPayload[7] = h & 0xff;
  vp8xPayload[8] = (h >> 8) & 0xff;
  vp8xPayload[9] = (h >> 16) & 0xff;

  const vp8xChunk = Buffer.alloc(18);
  vp8xChunk.write('VP8X', 0, 'ascii');
  vp8xChunk.writeUInt32LE(10, 4);
  vp8xPayload.copy(vp8xChunk, 8);

  const chunks = [vp8xChunk];
  if (includePayload) {
    const codec = frameOptions?.codec ?? 'VP8L';
    const frameWidth = frameOptions?.width ?? width;
    const frameHeight = frameOptions?.height ?? height;
    if (codec === 'VP8 ') {
      const vp8Chunk = Buffer.alloc(18);
      vp8Chunk.write('VP8 ', 0, 'ascii');
      vp8Chunk.writeUInt32LE(10, 4);
      vp8Chunk[8] = 0x00; // keyframe
      vp8Chunk[11] = 0x9d;
      vp8Chunk[12] = 0x01;
      vp8Chunk[13] = 0x2a;
      vp8Chunk.writeUInt16LE(frameWidth & 0x3fff, 14);
      vp8Chunk.writeUInt16LE(frameHeight & 0x3fff, 16);
      chunks.push(vp8Chunk);
    } else {
      const vp8lChunk = Buffer.alloc(14);
      vp8lChunk.write('VP8L', 0, 'ascii');
      vp8lChunk.writeUInt32LE(5, 4);
      vp8lChunk[8] = 0x2f;
      const bits = ((frameWidth - 1) & 0x3fff) | (((frameHeight - 1) & 0x3fff) << 14);
      vp8lChunk.writeUInt32LE(bits >>> 0, 9);
      vp8lChunk[13] = 0x00;
      chunks.push(vp8lChunk);
    }
  }

  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + body.length, 4);
  header.write('WEBP', 8, 'ascii');
  return Buffer.concat([header, body]);
}

describe('avatar validation and URL helpers', () => {
  it('accepts valid PNG, JPEG, and WebP (VP8, VP8L, VP8X) images within bounds', () => {
    const validPng = makePng(256, 256);
    const png = validateAvatarUpload(validPng.toString('base64'));
    expect(png.ok).toBe(true);
    if (png.ok) {
      expect(png.value.contentType).toBe('image/png');
      expect(png.value.width).toBe(256);
      expect(png.value.height).toBe(256);
      expect(png.value.sizeBytes).toBe(validPng.length);
    }

    const jpeg = validateAvatarUpload(makeJpeg(128, 128, 0xc2).toString('base64'));
    expect(jpeg.ok).toBe(true);
    if (jpeg.ok) {
      expect(jpeg.value.contentType).toBe('image/jpeg');
      expect(jpeg.value.width).toBe(128);
      expect(jpeg.value.height).toBe(128);
    }

    for (const buf of [makeWebpVp8(256, 256), makeWebpVp8L(64, 96), makeWebpVp8X(512, 512)]) {
      const res = validateAvatarUpload(buf.toString('base64'));
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value.contentType).toBe('image/webp');
      }
    }
  });

  it('rejects SVG, GIF, HTML, and arbitrary text payloads', () => {
    const payloads = [
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      Buffer.from('GIF89a\x10\x00\x10\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9'),
      Buffer.from('<!doctype html><html><body>hi</body></html>'),
      Buffer.from('not an image at all'),
    ];
    for (const payload of payloads) {
      const result = validateAvatarUpload(payload.toString('base64'));
      expect(result.ok).toBe(false);
    }
  });

  it('rejects corrupted, non-canonical, or data-URI-prefixed base64', () => {
    const pngBase64 = makePng(64, 64).toString('base64');
    expect(validateAvatarUpload('')).toEqual({ ok: false, error: 'Invalid avatar image data.' });
    expect(validateAvatarUpload('not!valid!base64')).toEqual({
      ok: false,
      error: 'Invalid avatar image data.',
    });
    expect(validateAvatarUpload(`data:image/png;base64,${pngBase64}`)).toEqual({
      ok: false,
      error: 'Invalid avatar image data.',
    });
    // Non-zero trailing bits in last base64 char before '=' padding
    const unalignedPng = makePng(64, 64, 0).toString('base64'); // length 58 -> ends with '=='
    const tampered = `${unalignedPng.slice(0, -3)}B==`;
    expect(validateAvatarUpload(tampered)).toEqual({
      ok: false,
      error: 'Invalid avatar image data.',
    });
  });

  it('rejects payloads exceeding 128 KiB decoded', () => {
    const basePngLen = makePng(256, 256, 0).length;
    const exactMax = makePng(256, 256, MAX_AVATAR_BYTES - basePngLen);
    expect(exactMax.length).toBe(MAX_AVATAR_BYTES);
    expect(validateAvatarUpload(exactMax.toString('base64')).ok).toBe(true);

    const tooBig = makePng(256, 256, MAX_AVATAR_BYTES - basePngLen + 1);
    expect(tooBig.length).toBe(MAX_AVATAR_BYTES + 1);
    const result = validateAvatarUpload(tooBig.toString('base64'));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('128 KiB');
    }
  });

  it('rejects truncated, polyglot, and structurally malformed PNG/JPEG/WebP payloads', () => {
    // 1. Truncated PNG (IHDR header only, no IDAT/IEND)
    const truncatedPng = makePng(64, 64).subarray(0, 24);
    expect(validateAvatarUpload(truncatedPng.toString('base64')).ok).toBe(false);

    // 2. PNG missing IDAT chunk (IHDR + IEND only)
    const noIdatPng = Buffer.concat([
      makePng(64, 64).subarray(0, 8 + 25),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]);
    expect(validateAvatarUpload(noIdatPng.toString('base64')).ok).toBe(false);

    // 3. Polyglot PNG with trailing bytes after IEND
    const polyglotPng = Buffer.concat([makePng(64, 64), Buffer.from('<script>alert(1)</script>')]);
    expect(validateAvatarUpload(polyglotPng.toString('base64')).ok).toBe(false);

    // 4. Fake JPEG with non-0xff byte at marker boundary before SOF
    const fakeJpegNonFf = Buffer.from([
      0xff, 0xd8, 0x00, 0xc0, 0x00, 0x09, 0x08, 0x00, 0x40, 0x00, 0x40, 0x03, 0x01, 0xff, 0xd9,
    ]);
    expect(validateAvatarUpload(fakeJpegNonFf.toString('base64')).ok).toBe(false);

    // 5. JPEG with marker 0x00 or nested SOI 0xFF 0xD8
    const jpegMarkerZero = Buffer.from([
      0xff, 0xd8, 0xff, 0x00, 0xff, 0xc0, 0x00, 0x09, 0x08, 0x00, 0x40, 0x00, 0x40, 0x03, 0x01,
      0xff, 0xd9,
    ]);
    expect(validateAvatarUpload(jpegMarkerZero.toString('base64')).ok).toBe(false);

    const jpegNestedSoi = Buffer.from([
      0xff, 0xd8, 0xff, 0xd8, 0xff, 0xc0, 0x00, 0x09, 0x08, 0x00, 0x40, 0x00, 0x40, 0x03, 0x01,
      0xff, 0xd9,
    ]);
    expect(validateAvatarUpload(jpegNestedSoi.toString('base64')).ok).toBe(false);

    // 6. JPEG with SOF segmentLength < 8
    const jpegShortSof = Buffer.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x07, 0x08, 0x00, 0x40, 0x00, 0x40, 0xff, 0xd9,
    ]);
    expect(validateAvatarUpload(jpegShortSof.toString('base64')).ok).toBe(false);

    // 7. JPEG missing EOI or with trailing garbage after EOI
    const validJpeg = makeJpeg(64, 64);
    expect(
      validateAvatarUpload(validJpeg.subarray(0, validJpeg.length - 2).toString('base64')).ok
    ).toBe(false);
    expect(
      validateAvatarUpload(Buffer.concat([validJpeg, Buffer.from('garbage')]).toString('base64')).ok
    ).toBe(false);

    // 8. Empty VP8X-only WebP (no VP8 or VP8L payload chunk)
    const emptyVp8x = makeWebpVp8X(256, 256, false);
    expect(validateAvatarUpload(emptyVp8x.toString('base64')).ok).toBe(false);

    // 9. WebP with trailing garbage after RIFF container
    const webpTrailing = Buffer.concat([makeWebpVp8(64, 64), Buffer.from('trailing')]);
    expect(validateAvatarUpload(webpTrailing.toString('base64')).ok).toBe(false);

    // 10. WebP VP8L with trailing garbage inside inflated RIFF size
    const webpInflated = Buffer.concat([makeWebpVp8L(64, 64), Buffer.from('ABCD')]);
    webpInflated.writeUInt32LE(webpInflated.length - 8, 4);
    expect(validateAvatarUpload(webpInflated.toString('base64')).ok).toBe(false);
  });

  it('enforces dimension bounds between 16 and 1024 px', () => {
    expect(validateAvatarUpload(makePng(15, 256).toString('base64')).ok).toBe(false);
    expect(validateAvatarUpload(makePng(256, 15).toString('base64')).ok).toBe(false);
    expect(validateAvatarUpload(makePng(1025, 256).toString('base64')).ok).toBe(false);
    expect(validateAvatarUpload(makeJpeg(16, 1024).toString('base64')).ok).toBe(true);
    expect(validateAvatarUpload(makeWebpVp8L(16, 16).toString('base64')).ok).toBe(true);
    expect(validateAvatarUpload(makeWebpVp8X(1024, 1024).toString('base64')).ok).toBe(true);
    expect(
      validateAvatarUpload(
        makeWebpVp8X(64, 64, true, { codec: 'VP8 ', width: 64, height: 64 }).toString('base64')
      ).ok
    ).toBe(true);
    expect(validateAvatarUpload(makeWebpVp8X(1025, 512).toString('base64')).ok).toBe(false);
  });

  it('rejects VP8X WebP images whose embedded VP8 or VP8L frame dimensions mismatch the canvas', () => {
    // Mismatched dimensions within bounds
    expect(
      validateAvatarUpload(
        makeWebpVp8X(64, 64, true, { codec: 'VP8L', width: 128, height: 64 }).toString('base64')
      ).ok
    ).toBe(false);
    expect(
      validateAvatarUpload(
        makeWebpVp8X(64, 64, true, { codec: 'VP8 ', width: 64, height: 128 }).toString('base64')
      ).ok
    ).toBe(false);

    // Oversized (>1024 px) embedded frame hidden behind a 64x64 VP8X canvas
    expect(
      validateAvatarUpload(
        makeWebpVp8X(64, 64, true, { codec: 'VP8L', width: 4096, height: 4096 }).toString('base64')
      ).ok
    ).toBe(false);
    expect(
      validateAvatarUpload(
        makeWebpVp8X(64, 64, true, { codec: 'VP8 ', width: 4096, height: 4096 }).toString('base64')
      ).ok
    ).toBe(false);
  });

  it('builds production managed URLs accepted by validHttpsImageUrl and detects them', () => {
    const id = '12345678-1234-4234-8234-123456789abc';
    const prodUrl = buildManagedAvatarUrl(id, 'https://app.kilo.ai');
    expect(prodUrl).toBe(`https://app.kilo.ai/api/avatars/${id}`);
    expect(validHttpsImageUrl(prodUrl)).toBe(prodUrl);
    expect(isManagedAvatarUrl(prodUrl, 'https://app.kilo.ai')).toBe(true);
    expect(extractManagedAvatarId(prodUrl, 'https://app.kilo.ai')).toBe(id);

    expect(
      isManagedAvatarUrl('https://lh3.googleusercontent.com/a/photo', 'https://app.kilo.ai')
    ).toBe(false);
    expect(
      isManagedAvatarUrl(`https://evil.example/api/avatars/${id}`, 'https://app.kilo.ai')
    ).toBe(false);
    expect(
      isManagedAvatarUrl(`https://app.kilo.ai/api/avatars/${id}?foo=1`, 'https://app.kilo.ai')
    ).toBe(false);
    expect(
      isManagedAvatarUrl('https://app.kilo.ai/api/avatars/not-a-uuid', 'https://app.kilo.ai')
    ).toBe(false);
  });

  it('validates content types and avatar IDs strictly', () => {
    expect(isAllowedAvatarContentType('image/png')).toBe(true);
    expect(isAllowedAvatarContentType('image/jpeg')).toBe(true);
    expect(isAllowedAvatarContentType('image/webp')).toBe(true);
    expect(isAllowedAvatarContentType('image/svg+xml')).toBe(false);
    expect(isAllowedAvatarContentType('image/gif')).toBe(false);
    expect(isAllowedAvatarContentType(null)).toBe(false);

    expect(isValidAvatarId('12345678-1234-4234-8234-123456789abc')).toBe(true);
    expect(isValidAvatarId('../etc/passwd')).toBe(false);
    expect(isValidAvatarId('not-a-uuid')).toBe(false);
  });
});
