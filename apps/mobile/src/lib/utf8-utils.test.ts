import { describe, expect, it, vi } from 'vitest';

import { exceedsUtf8ByteLimit, truncateUtf8, utf8ByteLength } from './utf8-utils';

describe('utf8ByteLength', () => {
  it('counts ASCII, two-byte, three-byte, surrogate-pair and lone-surrogate code units', () => {
    expect(utf8ByteLength('')).toBe(0);
    expect(utf8ByteLength('plain ascii')).toBe(11);
    expect(utf8ByteLength('é')).toBe(2);
    expect(utf8ByteLength('€')).toBe(3);
    expect(utf8ByteLength('😀')).toBe(4);
    expect(utf8ByteLength('\uD83D')).toBe(3);
    expect(utf8ByteLength('\uDE00')).toBe(3);
    expect(utf8ByteLength('aé€😀\uD83D!\uDE00')).toBe(1 + 2 + 3 + 4 + 3 + 1 + 3);
  });
});

describe('exceedsUtf8ByteLimit', () => {
  it('matches utf8ByteLength at exact boundaries for every character width', () => {
    const samples = [
      '',
      'plain ascii',
      'é'.repeat(50),
      '€'.repeat(50),
      '😀'.repeat(50),
      '\uD83D'.repeat(50),
      '\uDE00'.repeat(50),
      'aé€😀'.repeat(20),
    ];
    for (const value of samples) {
      const length = utf8ByteLength(value);
      for (const limit of [length - 2, length - 1, length, length + 1, length + 2]) {
        expect(exceedsUtf8ByteLimit(value, limit)).toBe(length > limit);
      }
    }
  });

  it('handles zero, negative, infinite and NaN limits', () => {
    for (const value of ['', 'a', 'é', '😀']) {
      const length = utf8ByteLength(value);
      for (const limit of [0, -1, -Infinity, Infinity, Number.NaN]) {
        expect(exceedsUtf8ByteLimit(value, limit)).toBe(length > limit);
      }
    }
  });

  it('uses length bounds without scanning outside the intermediate band', () => {
    const charCodeAt = vi.spyOn(String.prototype, 'charCodeAt');
    try {
      const ascii = 'a'.repeat(200);
      // value.length > maxBytes: always true, no scan.
      expect(exceedsUtf8ByteLimit(ascii, 199)).toBe(true);
      expect(charCodeAt).not.toHaveBeenCalled();

      // value.length * 3 <= maxBytes: always false, no scan.
      expect(exceedsUtf8ByteLimit(ascii, 600)).toBe(false);
      expect(charCodeAt).not.toHaveBeenCalled();

      // Intermediate band with two-byte characters: scanning detects the
      // overflow before reaching the end, and must not use a 2x bound.
      const twoByte = 'é'.repeat(200);
      expect(exceedsUtf8ByteLimit(twoByte, 300)).toBe(true);
      expect(charCodeAt.mock.calls.length).toBeGreaterThan(0);
      expect(charCodeAt.mock.calls.length).toBeLessThan(200);

      // A 2x bound would wrongly accept 300 bytes under a 250-byte limit.
      charCodeAt.mockClear();
      expect(exceedsUtf8ByteLimit('€'.repeat(100), 250)).toBe(true);
      expect(charCodeAt.mock.calls.length).toBeGreaterThan(0);
    } finally {
      charCodeAt.mockRestore();
    }
  });

  it('counts surrogate pairs as four bytes and lone surrogates as three', () => {
    expect(exceedsUtf8ByteLimit('😀', 3)).toBe(true);
    expect(exceedsUtf8ByteLimit('😀', 4)).toBe(false);
    // Two code units would fit a 2x length bound, but the pair is 4 bytes.
    expect(exceedsUtf8ByteLimit('😀'.repeat(100), 250)).toBe(true);
    expect(exceedsUtf8ByteLimit('\uD83D', 2)).toBe(true);
    expect(exceedsUtf8ByteLimit('\uD83D', 3)).toBe(false);
    expect(exceedsUtf8ByteLimit('\uDE00', 2)).toBe(true);
    expect(exceedsUtf8ByteLimit('\uDE00', 3)).toBe(false);
  });
});

describe('truncateUtf8', () => {
  it('returns the longest prefix within the byte budget without splitting code points', () => {
    expect(truncateUtf8('aé€😀', 0)).toBe('');
    expect(truncateUtf8('aé€😀', -1)).toBe('');
    expect(truncateUtf8('aé€😀', 1)).toBe('a');
    expect(truncateUtf8('aé€😀', 3)).toBe('aé');
    expect(truncateUtf8('aé€😀', 6)).toBe('aé€');
    expect(truncateUtf8('aé€😀', 9)).toBe('aé€');
    expect(truncateUtf8('aé€😀', 10)).toBe('aé€😀');
  });
});
