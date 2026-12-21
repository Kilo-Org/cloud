import { describe, expect, it, vi } from 'vitest';

import { displaySafeText, hasVisibleGlyph } from './display-text';

describe('displaySafeText', () => {
  it('leaves an ordinary command exactly as it is', () => {
    expect(displaySafeText('rg todo 2>/dev/null')).toBe('rg todo 2>/dev/null');
    expect(displaySafeText('pnpm test --filter @kilocode/app-shared')).toBe(
      'pnpm test --filter @kilocode/app-shared'
    );
    expect(displaySafeText('/var/tmp/scope/**')).toBe('/var/tmp/scope/**');
  });

  it('leaves non-Latin text readable, including joined scripts', () => {
    expect(displaySafeText('echo "مرحبا"')).toBe('echo "مرحبا"');
    expect(displaySafeText('echo שלום')).toBe('echo שלום');
    expect(displaySafeText('echo नमस्ते')).toBe('echo नमस्ते');
    expect(displaySafeText('echo "क्‍ष"')).toBe('echo "क्‍ष"');
    expect(displaySafeText('echo 👋🏽')).toBe('echo 👋🏽');
  });

  it('spells out a format character', () => {
    expect(displaySafeText('echo \u202Erm -rf /\u202C')).toBe('echo \\u202erm -rf /\\u202c');
    expect(displaySafeText('\u2066a\u2069')).toBe('\\u2066a\\u2069');
    expect(displaySafeText('\u2068a\u2069')).toBe('\\u2068a\\u2069');
    expect(displaySafeText('\u200Ea\u200F')).toBe('\\u200ea\\u200f');
    expect(displaySafeText('\u061Ca')).toBe('\\u061ca');
    expect(displaySafeText('a\u200Bb')).toBe('a\\u200bb');
    expect(displaySafeText('a\u2060b')).toBe('a\\u2060b');
    expect(displaySafeText('a\uFEFFb')).toBe('a\\ufeffb');
    expect(displaySafeText('a\u2028b\u2029c')).toBe('a\\u2028b\\u2029c');
  });

  it('spells out a line break and the other control characters', () => {
    expect(displaySafeText('first\nsecond')).toBe('first\\nsecond');
    expect(displaySafeText('a\rb\tc')).toBe('a\\rb\\tc');
    expect(displaySafeText('a\u0000b')).toBe('a\\x00b');
    expect(displaySafeText('a\u0007b')).toBe('a\\x07b');
    expect(displaySafeText('a\u001Bb[31mred')).toBe('a\\x1bb[31mred');
    expect(displaySafeText('a\u007Fb')).toBe('a\\x7fb');
    expect(displaySafeText('a\u0085b')).toBe('a\\x85b');
    expect(displaySafeText('a\u009Fb')).toBe('a\\x9fb');
  });

  it('keeps the joiners that shape a joined script', () => {
    expect(displaySafeText('a\u200Cb')).toBe('a\u200Cb');
    expect(displaySafeText('a\u200Db')).toBe('a\u200Db');
  });

  it('prints a literal backslash as two backslashes', () => {
    expect(displaySafeText('echo \\u202E')).toBe('echo \\\\u202E');
    expect(displaySafeText('C:\\tmp\\n')).toBe('C:\\\\tmp\\\\n');
    expect(displaySafeText('\\')).toBe('\\\\');
  });

  it('spells out a soft hyphen', () => {
    expect(displaySafeText('a\u00ADb')).toBe('a\\u00adb');
    expect(displaySafeText('\u00AD')).toBe('\\u00ad');
  });

  it('spells out a format character above the Basic Multilingual Plane', () => {
    expect(displaySafeText('a\u{E0001}b')).toBe('a\\U000E0001b');
    expect(displaySafeText('a\u{E007F}b')).toBe('a\\U000E007Fb');
  });

  it('spells out an invisible filler', () => {
    expect(displaySafeText('a\u3164b')).toBe('a\\u3164b');
    expect(displaySafeText('\u115F\u1160\u2800\uFFA0')).toBe('\\u115f\\u1160\\u2800\\uffa0');
  });

  it('keeps a visible combining mark', () => {
    expect(displaySafeText('e\u0301')).toBe('e\u0301');
    expect(displaySafeText('a\u0308\u0304b')).toBe('a\u0308\u0304b');
  });

  it('spells out non-ASCII space separators', () => {
    expect(displaySafeText('a\u00A0b')).toBe('a\\u00a0b');
    expect(displaySafeText('a\u1680b')).toBe('a\\u1680b');
    expect(displaySafeText('a\u2000b')).toBe('a\\u2000b');
    expect(displaySafeText('a\u200Ab')).toBe('a\\u200ab');
    expect(displaySafeText('a\u202Fb')).toBe('a\\u202fb');
    expect(displaySafeText('a\u205Fb')).toBe('a\\u205fb');
    expect(displaySafeText('a\u3000b')).toBe('a\\u3000b');
  });

  it('spells out invisible default-ignorable code points', () => {
    expect(displaySafeText('a\u034Fb')).toBe('a\\u034fb');
    expect(displaySafeText('a\u17B4b')).toBe('a\\u17b4b');
    expect(displaySafeText('a\u17B5b')).toBe('a\\u17b5b');
    expect(displaySafeText('a\u180Bb\u180C\u180D\u180F')).toBe('a\\u180bb\\u180c\\u180d\\u180f');
    expect(displaySafeText('\u2764\uFE0F')).toBe('\u2764\\ufe0f');
    expect(displaySafeText('a\uFE00b')).toBe('a\\ufe00b');
    expect(displaySafeText('a\u{E0100}b')).toBe('a\\U000E0100b');
    expect(displaySafeText('a\u2065b')).toBe('a\\u2065b');
    expect(displaySafeText('a\uFFF0b')).toBe('a\\ufff0b');
  });

  it('prints distinct inputs differently', () => {
    expect(displaySafeText('a b')).not.toBe(displaySafeText('a\u00A0b'));
    expect(displaySafeText('ab')).not.toBe(displaySafeText('a\u034Fb'));
  });

  it('keeps an astral character whole', () => {
    expect(displaySafeText('\u{1F44B}')).toBe('\u{1F44B}');
  });

  it('spells out a lone surrogate and keeps a surrogate pair whole', () => {
    expect(displaySafeText('a\uD800b')).toBe('a\\ud800b');
    expect(displaySafeText('\uDC00')).toBe('\\udc00');
    expect(displaySafeText('\uD83D\uDE00')).toBe('\uD83D\uDE00');
  });

  it('returns clean input after a single test and stays stable across calls', () => {
    const input = 'pnpm test --filter @kilocode/app-shared';
    const testSpy = vi.spyOn(RegExp.prototype, 'test');
    try {
      expect(displaySafeText(input)).toBe(input);
      expect(testSpy).toHaveBeenCalledTimes(1);
    } finally {
      testSpy.mockRestore();
    }
    expect(displaySafeText('')).toBe('');
    expect(displaySafeText('echo مرحبا 👋🏽')).toBe('echo مرحبا 👋🏽');
  });

  it('repeats escaping without carrying regex state between calls', () => {
    expect(displaySafeText('a\nb')).toBe('a\\nb');
    expect(displaySafeText('a\nb')).toBe('a\\nb');
    expect(displaySafeText('a\u3164b')).toBe('a\\u3164b');
    expect(displaySafeText('a\u3164b')).toBe('a\\u3164b');
  });
});

describe('hasVisibleGlyph', () => {
  it('accepts text a person can read', () => {
    expect(hasVisibleGlyph('Acme')).toBe(true);
    expect(hasVisibleGlyph('https://acme.test')).toBe(true);
    expect(hasVisibleGlyph('مرحبا')).toBe(true);
    expect(hasVisibleGlyph('\u{1F44B}')).toBe(true);
  });

  it('accepts a combining mark beside a letter', () => {
    expect(hasVisibleGlyph('e\u0301')).toBe(true);
  });

  it('rejects a value that draws nothing', () => {
    expect(hasVisibleGlyph('')).toBe(false);
    expect(hasVisibleGlyph('\u202e\u2066')).toBe(false);
    expect(hasVisibleGlyph('\u200b\u200e\u200f\u061c\uFEFF')).toBe(false);
    expect(hasVisibleGlyph('\u00ad')).toBe(false);
    expect(hasVisibleGlyph('\u115F\u1160\u2800\u3164\uFFA0')).toBe(false);
    expect(hasVisibleGlyph('\u200c\u200d')).toBe(false);
    expect(hasVisibleGlyph('\u2028\u2029')).toBe(false);
  });

  it('rejects a mark that has nothing to attach to', () => {
    expect(hasVisibleGlyph('\uFE00')).toBe(false);
    expect(hasVisibleGlyph('\uFE0F\uFE0E')).toBe(false);
    expect(hasVisibleGlyph('\u034F')).toBe(false);
    expect(hasVisibleGlyph('\u180B\u180C')).toBe(false);
    expect(hasVisibleGlyph('\u17B4')).toBe(false);
    expect(hasVisibleGlyph('\u0301\u0308')).toBe(false);
  });

  it('rejects a lone surrogate and accepts a surrogate pair', () => {
    expect(hasVisibleGlyph('\uD800')).toBe(false);
    expect(hasVisibleGlyph('\uDC00\uD800')).toBe(false);
    expect(hasVisibleGlyph('\uD83D\uDE00')).toBe(true);
    expect(hasVisibleGlyph('a\uD800')).toBe(true);
  });
});
