import { describe, expect, it } from 'vitest';

import { checkDefaultTerminalTheme } from '../../scripts/generate-default-terminal-theme.mjs';
import defaultTerminalTheme from './default-terminal-theme.json';
import { DEFAULT_TERMINAL_THEME, parseColor, resolveTheme } from './src/terminal/theme';

describe('parseColor', () => {
  it.each([
    ['#abc', -5588020],
    ['#ABC', -5588020],
    ['#a1b2c3', -6180157],
    ['#A1B2C3', -6180157],
    ['#f00', -65536],
    ['#ff0000', -65536],
    ['#80ff0000', -2130771968],
    ['#80000000', -2147483648],
    ['#00000000', 0],
    ['#ffffffff', -1],
  ])('parses %s as signed ARGB %i', (value, expected) => {
    expect(parseColor(value)).toBe(expected);
  });

  it.each(['red', '#12', '#1234', '#12345', '#1234567', '#123456789', '#ggg', 'abc', ''])(
    'rejects malformed colour %j',
    value => {
      expect(() => parseColor(value)).toThrow();
    }
  );
});

describe('default terminal theme source', () => {
  it('reads the 20 palette colours from default-terminal-theme.json', () => {
    expect(defaultTerminalTheme).toEqual(DEFAULT_TERMINAL_THEME);
    expect(defaultTerminalTheme.ansi).toHaveLength(16);
    expect(Object.keys(defaultTerminalTheme).sort()).toEqual([
      'ansi',
      'background',
      'cursor',
      'foreground',
      'selection',
    ]);
  });

  it('keeps the generated native themes aligned with default-terminal-theme.json', () => {
    expect(checkDefaultTerminalTheme()).toEqual([]);
  });
});

describe('resolveTheme', () => {
  it('resolves every colour from the default theme when none is supplied', () => {
    const resolved = resolveTheme();

    expect(resolved.foreground).toBe(parseColor(DEFAULT_TERMINAL_THEME.foreground));
    expect(resolved.background).toBe(parseColor(DEFAULT_TERMINAL_THEME.background));
    expect(resolved.cursor).toBe(parseColor(DEFAULT_TERMINAL_THEME.cursor));
    expect(resolved.selection).toBe(parseColor(DEFAULT_TERMINAL_THEME.selection));
    expect(resolved.ansi).toEqual(DEFAULT_TERMINAL_THEME.ansi.map(parseColor));
    expect(resolved.ansi).toHaveLength(16);
  });

  it('resolves supplied overrides and keeps defaults for omitted colours', () => {
    const ansi = Array.from({ length: 16 }, (_, index) => {
      const hex = index.toString(16).padStart(2, '0');
      return `#${hex}${hex}${hex}`;
    });
    const resolved = resolveTheme({
      foreground: '#fff',
      background: '#000000',
      selection: '#80000000',
      ansi,
    });

    expect(resolved.foreground).toBe(-1);
    expect(resolved.background).toBe(-16777216);
    expect(resolved.selection).toBe(-2147483648);
    expect(resolved.cursor).toBe(parseColor(DEFAULT_TERMINAL_THEME.cursor));
    expect(resolved.ansi).toHaveLength(16);
    expect(resolved.ansi).toEqual(ansi.map(color => parseColor(color)));
  });

  it.each([0, 1, 15, 17])('rejects an explicit ANSI palette with %i entries', length => {
    const ansi = Array.from({ length }, () => '#000000');

    expect(() => resolveTheme({ ansi })).toThrow(/16 ANSI/);
  });
});
