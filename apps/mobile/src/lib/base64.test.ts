import { describe, expect, it, vi } from 'vitest';

import { encodeBase64 } from '@/lib/base64';

/** Largest spread the encoder may pass to `String.fromCodePoint` at once. */
const MAX_FROM_CODE_POINT_ARGUMENTS = 8192;

function reference(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function patternedBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * 37 + 11) % 256;
  }
  return bytes;
}

describe('encodeBase64', () => {
  it('encodes empty input as an empty string', () => {
    expect(encodeBase64(new Uint8Array(0))).toBe('');
  });

  it('covers every byte value with standard alphabet output', () => {
    const allBytes = Uint8Array.from({ length: 256 }, (_, index) => index);
    expect(encodeBase64(allBytes)).toBe(reference(allBytes));
  });

  it('handles each remainder length with the right padding', () => {
    for (let length = 0; length <= 9; length += 1) {
      const bytes = patternedBytes(length);
      expect(encodeBase64(bytes)).toBe(reference(bytes));
    }
  });

  it('encodes non-ASCII UTF-8 bytes', () => {
    const bytes = new TextEncoder().encode('{"instructions":["rules/café-日本語.md"]}');
    expect(encodeBase64(bytes)).toBe(reference(bytes));
  });

  it('matches the reference across the chunk boundary and multi-chunk payloads', () => {
    for (const length of [6143, 6144, 6145, 12_289, 20_000]) {
      const bytes = patternedBytes(length);
      expect(encodeBase64(bytes)).toBe(reference(bytes));
    }
  });

  it('bounds every String.fromCodePoint call to the chunk size', () => {
    const fromCodePoint = vi.spyOn(String, 'fromCodePoint');
    let callSizes: number[] = [];
    try {
      const bytes = patternedBytes(20_000);
      expect(encodeBase64(bytes)).toBe(reference(bytes));
      callSizes = fromCodePoint.mock.calls.map(args => args.length);
    } finally {
      fromCodePoint.mockRestore();
    }
    expect(callSizes.length).toBeGreaterThan(1);
    expect(callSizes.every(size => size > 0 && size <= MAX_FROM_CODE_POINT_ARGUMENTS)).toBe(true);
  });
});
