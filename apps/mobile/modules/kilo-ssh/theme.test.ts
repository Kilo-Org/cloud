import { describe, expect, it } from 'vitest';

import { DEFAULT_TERMINAL_THEME, parseColor, resolveTheme } from './src/terminal/theme';

const ansiValues = (colors: readonly string[]): number[] => colors.map(color => parseColor(color));

describe('parseColor', () => {
  it('expands 3-digit hex shorthand case-insensitively to opaque ARGB', () => {
    expect(parseColor('#abc')).toBe(parseColor('#aabbcc'));
    expect(parseColor('#ABC')).toBe(parseColor('#aabbcc'));
    expect(parseColor('#000')).toBe(parseColor('#000000'));
    expect(parseColor('#fff')).toBe(-1);
  });

  it('prefixes opaque alpha to 6-digit hex values', () => {
    expect(parseColor('#d8dee9')).toBe(-2564375);
    expect(parseColor('#101418')).toBe(-15723496);
  });

  it('preserves the explicit alpha byte on 8-digit ARGB hex values', () => {
    expect(parseColor('#553b82c4')).toBe(1429963460);
    expect(parseColor('#00553b82')).toBe(0x00553b82);
    expect(parseColor('#ff3b82c4')).toBe(-12877116);
  });

  it('converts unsigned 32-bit ARGB values to signed 32-bit integers at the boundary', () => {
    expect(parseColor('#00000000')).toBe(0);
    expect(parseColor('#7fffffff')).toBe(2147483647);
    expect(parseColor('#80000000')).toBe(-2147483648);
    expect(parseColor('#ffffffff')).toBe(-1);
  });

  it.each([
    'abc',
    '#',
    '#ab',
    '#abcd',
    '#abcde',
    '#abcdefg',
    '#abcdefghi',
    '#gggggg',
    ' #abc',
    '#abc ',
    '',
  ])('rejects malformed colour %j', value => {
    expect(() => parseColor(value)).toThrow(/Invalid terminal colour/);
  });
});

describe('resolveTheme', () => {
  it('resolves every field from the default theme when given no overrides', () => {
    expect(resolveTheme()).toEqual({
      foreground: parseColor(DEFAULT_TERMINAL_THEME.foreground),
      background: parseColor(DEFAULT_TERMINAL_THEME.background),
      cursor: parseColor(DEFAULT_TERMINAL_THEME.cursor),
      selection: parseColor(DEFAULT_TERMINAL_THEME.selection),
      ansi: ansiValues(DEFAULT_TERMINAL_THEME.ansi),
    });
    expect(resolveTheme({})).toEqual(resolveTheme());
    expect(resolveTheme().ansi).toHaveLength(16);
  });

  it('merges partial scalar overrides while preserving unspecified defaults', () => {
    expect(resolveTheme({ foreground: '#fff', selection: '#80112233' })).toEqual({
      foreground: -1,
      background: parseColor(DEFAULT_TERMINAL_THEME.background),
      cursor: parseColor(DEFAULT_TERMINAL_THEME.cursor),
      selection: parseColor('#80112233'),
      ansi: ansiValues(DEFAULT_TERMINAL_THEME.ansi),
    });
  });

  it('replaces the palette when a full 16-colour custom ANSI palette is given', () => {
    const ansi = Array.from({ length: 16 }, (_, index) => {
      return `#${index.toString(16).padStart(3, '0')}`;
    });
    const resolved = resolveTheme({ ansi });
    expect(resolved.ansi).toEqual(ansiValues(ansi));
    expect(resolved.foreground).toBe(parseColor(DEFAULT_TERMINAL_THEME.foreground));
  });

  it.each([0, 15, 17])('rejects an ANSI palette with %i entries', count => {
    const ansi = Array.from({ length: count }, () => '#ffffff');
    expect(() => resolveTheme({ ansi })).toThrow(/16 ANSI colours/);
  });

  it('rejects invalid scalar colours', () => {
    expect(() => resolveTheme({ foreground: 'nope' })).toThrow(/Invalid terminal colour/);
    expect(() => resolveTheme({ selection: '#12345' })).toThrow(/Invalid terminal colour/);
  });

  it('rejects invalid colours in any ANSI slot', () => {
    const ansi = [...DEFAULT_TERMINAL_THEME.ansi];
    ansi[7] = '#zzzzzz';
    expect(() => resolveTheme({ ansi })).toThrow(/Invalid terminal colour/);
  });
});
