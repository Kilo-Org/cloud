import { parseEnv } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  encodePortableDotenvValue,
  formatDotenvValue,
  parseDotenvValue,
  quoteEscapedDotenvValue,
} from './dotenv';

describe('dotenv codec', () => {
  it('round-trips portable values identically through Node util.parseEnv and parseDotenvValue', () => {
    const cases: Array<[string, string]> = [
      ['WITH_DOUBLE_QUOTE', 'say "hi"'],
      ['WITH_BACKSLASH', 'C:\\Users\\dev'],
      ['JSON', '{"key":"value","nested":{"flag":true}}'],
      ['WITH_TAB', 'col1\tcol2'],
      ['WITH_HASH', 'val # not a comment'],
      ['WITH_APOSTROPHE', "it's fine"],
      ['MULTILINE', 'line one\nline two'],
      ['LEADING_BACKTICK', '`literal`'],
      ['WITH_SPACE', 'FlyV1 abc'],
      ['EMPTY', ''],
    ];

    for (const [key, value] of cases) {
      const line = `${key}=${formatDotenvValue(value)}`;
      expect(parseDotenvValue(line.slice(line.indexOf('=') + 1).trim())).toBe(value);
      expect(parseEnv(`${line}\n`)[key]).toBe(value);
    }
  });

  it('keeps double quotes for spaced tokens such as FLY_API_TOKEN', () => {
    expect(formatDotenvValue('FlyV1 abc')).toBe('"FlyV1 abc"');
    expect(encodePortableDotenvValue('FlyV1 abc')).toBe('"FlyV1 abc"');
  });

  it('decodes quoted values followed by inline comments', () => {
    expect(parseDotenvValue('"value" # note')).toBe('value');
    expect(parseDotenvValue("'value' # note")).toBe('value');
    expect(parseDotenvValue('"val # inside" # note')).toBe('val # inside');
    expect(parseDotenvValue("'val # inside' # note")).toBe('val # inside');
    expect(parseDotenvValue('"say \\"hi\\"" # note')).toBe('say "hi"');
    expect(parseDotenvValue("'C:\\' # note")).toBe('C:\\');
    expect(parseDotenvValue("'val \\\\' # note")).toBe('val \\\\');
    expect(parseDotenvValue('plain # note')).toBe('plain');
  });

  it('rejects values with no portable form', () => {
    expect(() => formatDotenvValue(`both ' and "`)).toThrow();
    expect(() => formatDotenvValue('line\r\nbreak')).toThrow();
    expect(() => formatDotenvValue('C:\\Program Files\\')).toThrow();
    expect(encodePortableDotenvValue(`both ' and "`)).toBeUndefined();
    expect(encodePortableDotenvValue('line\r\nbreak')).toBeUndefined();
    expect(encodePortableDotenvValue('C:\\Program Files\\')).toBeUndefined();
    expect(encodePortableDotenvValue('C:\\Users\\dev\\')).toBe('C:\\Users\\dev\\');
  });

  it('keeps an escaped fallback that still round-trips through parseDotenvValue', () => {
    const value = `both ' and "`;
    const line = `KEY=${quoteEscapedDotenvValue(value)}`;
    expect(parseDotenvValue(line.slice(line.indexOf('=') + 1).trim())).toBe(value);
  });
});
