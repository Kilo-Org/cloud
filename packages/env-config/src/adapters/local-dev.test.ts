import { describe, expect, it } from 'vitest';
import { formatEnvValue, parseEnvFile, parseEnvValue, quoteEnvValue } from '../index';

const SPECIAL_VALUES = [
  '',
  'simple-token_123',
  'https://example.test/path?a=1&b=2',
  'with spaces',
  'tab\tvalue',
  'hash # value',
  '#leading',
  "single'quote",
  'double"quote',
  'back\\slash',
  'line1\nline2',
  'line1\rline2',
  'line1\r\nline2',
  'literal \\n and \\\\ sequences',
  `'mixed' "quotes" \\ # \t\r\n`,
];

describe('dotenv value codec', () => {
  it('round-trips every value form through formatted lines', () => {
    for (const value of SPECIAL_VALUES) {
      const formatted = formatEnvValue(value);
      expect(formatted).not.toContain('\n');
      expect(formatted).not.toContain('\r');

      const parsed = parseEnvFile(`KEY=${formatted}\n`);
      expect(parsed.get('KEY')).toBe(value);
    }
  });

  it('leaves simple tokens and URLs unquoted', () => {
    expect(formatEnvValue('abc_123-xyz')).toBe('abc_123-xyz');
    expect(formatEnvValue('https://example.test/path?a=1')).toBe('https://example.test/path?a=1');
  });

  it('quotes values with special characters and escapes line breaks', () => {
    expect(quoteEnvValue('a\nb\rc"d\\e')).toBe('"a\\nb\\rc\\"d\\\\e"');
    expect(quoteEnvValue('a\tb')).toBe('"a\tb"');
  });

  it('reads legacy double-quoted, single-quoted, and unquoted values', () => {
    expect(parseEnvValue('"line1\\nline2"')).toBe('line1\nline2');
    expect(parseEnvValue('"carriage\\rreturn"')).toBe('carriage\rreturn');
    expect(parseEnvValue('"quoted \\"value\\""')).toBe('quoted "value"');
    expect(parseEnvValue('"back\\\\slash"')).toBe('back\\slash');
    expect(parseEnvValue('"unknown \\t escape"')).toBe('unknown \\t escape');
    expect(parseEnvValue('"C:\\temp\\dir"')).toBe('C:\\temp\\dir');

    expect(parseEnvValue("'line1\\nline2'")).toBe('line1\\nline2');
    expect(parseEnvValue("'literal \\\\ value'")).toBe('literal \\\\ value');

    expect(parseEnvValue('"quoted" # comment')).toBe('quoted');
    expect(parseEnvValue("'literal' # comment")).toBe('literal');
    expect(parseEnvValue('"foo" # "bar"')).toBe('foo');
    expect(parseEnvValue('"escaped \\"quote\\"" # comment')).toBe('escaped "quote"');
    expect(parseEnvValue('value # comment')).toBe('value');
    expect(parseEnvValue('  padded value  ')).toBe('padded value');
    expect(parseEnvValue('#comment')).toBe('');
    expect(parseEnvValue('#')).toBe('');
    expect(parseEnvValue('')).toBe('');
    expect(parseEnvValue('a#b')).toBe('a#b');
  });

  it('parses env files with comments, blanks, and later assignments winning', () => {
    const parsed = parseEnvFile(
      [
        '# KEY=commented',
        '',
        'KEY=first',
        'OTHER="quoted value"',
        'KEY="line1\\nline2"',
        'EMPTY=',
      ].join('\r\n')
    );

    expect(parsed.get('KEY')).toBe('line1\nline2');
    expect(parsed.get('OTHER')).toBe('quoted value');
    expect(parsed.get('EMPTY')).toBe('');
  });

  it('strips trailing comments after quoted values without corrupting their contents', () => {
    const parsed = parseEnvFile(
      [
        'DOUBLE="secret value" # trailing note',
        "SINGLE='single quoted' # another note",
        'TRICKY="foo # bar" # "quoted comment"',
      ].join('\n')
    );

    expect(parsed.get('DOUBLE')).toBe('secret value');
    expect(parsed.get('SINGLE')).toBe('single quoted');
    expect(parsed.get('TRICKY')).toBe('foo # bar');
  });
});
