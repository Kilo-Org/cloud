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

function makePng(width: number, height: number, extraBytes = 0): Buffer {
  const header = Buffer.alloc(24 + extraBytes);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  // IHDR length = 13
  header.writeUInt32BE(13, 8);
  // IHDR type
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

function makeJpeg(width: number, height: number, sofMarker = 0xc0): Buffer {
  // SOI + APP0 (empty) + SOF0 + EOI
  const buf = Buffer.alloc(2 + 4 + 11 + 2);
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
  const buf = Buffer.alloc(25);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8L', 12, 'ascii');
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(bits >>> 0, 21);
  return buf;
}

function makeWebpVp8X(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return buf;
}

describe('avatar validation and URL helpers', () => {
  it('accepts valid PNG, JPEG, and WebP (VP8, VP8L, VP8X) images within bounds', () => {
    const png = validateAvatarUpload(makePng(256, 256).toString('base64'));
    expect(png.ok).toBe(true);
    if (png.ok) {
      expect(png.value.contentType).toBe('image/png');
      expect(png.value.width).toBe(256);
      expect(png.value.height).toBe(256);
      expect(png.value.sizeBytes).toBe(24);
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
    const unalignedPng = makePng(64, 64, 1).toString('base64'); // length 25 -> ends with '=='
    const tampered = `${unalignedPng.slice(0, -3)}B==`;
    expect(validateAvatarUpload(tampered)).toEqual({
      ok: false,
      error: 'Invalid avatar image data.',
    });
  });

  it('rejects payloads exceeding 128 KiB decoded', () => {
    const exactMax = makePng(256, 256, MAX_AVATAR_BYTES - 24);
    expect(exactMax.length).toBe(MAX_AVATAR_BYTES);
    expect(validateAvatarUpload(exactMax.toString('base64')).ok).toBe(true);

    const tooBig = makePng(256, 256, MAX_AVATAR_BYTES - 24 + 1);
    expect(tooBig.length).toBe(MAX_AVATAR_BYTES + 1);
    const result = validateAvatarUpload(tooBig.toString('base64'));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('128 KiB');
    }
  });

  it('enforces dimension bounds between 16 and 1024 px', () => {
    expect(validateAvatarUpload(makePng(15, 256).toString('base64')).ok).toBe(false);
    expect(validateAvatarUpload(makePng(256, 15).toString('base64')).ok).toBe(false);
    expect(validateAvatarUpload(makePng(1025, 256).toString('base64')).ok).toBe(false);
    expect(validateAvatarUpload(makeJpeg(16, 1024).toString('base64')).ok).toBe(true);
    expect(validateAvatarUpload(makeWebpVp8L(16, 16).toString('base64')).ok).toBe(true);
    expect(validateAvatarUpload(makeWebpVp8X(1024, 1024).toString('base64')).ok).toBe(true);
    expect(validateAvatarUpload(makeWebpVp8X(1025, 512).toString('base64')).ok).toBe(false);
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
