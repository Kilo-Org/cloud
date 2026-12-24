import { describe, expect, it } from 'vitest';

import { hasControlChars, quoteShellArg, stripControlChars } from './shell-quote';

describe('quoteShellArg', () => {
  it('wraps a plain word', () => {
    expect(quoteShellArg('kilo')).toBe("'kilo'");
  });

  it('keeps spaces inside one word', () => {
    expect(quoteShellArg('my shell')).toBe("'my shell'");
  });

  it('closes and reopens around an embedded quote', () => {
    expect(quoteShellArg("it's")).toBe(String.raw`'it'\''s'`);
  });

  it('neutralises shell syntax', () => {
    expect(quoteShellArg('a; rm -rf ~')).toBe("'a; rm -rf ~'");
    expect(quoteShellArg('$(whoami)')).toBe("'$(whoami)'");
  });

  it('allows printable ASCII, punctuation, quotes and Unicode', () => {
    for (const value of ['my shell', `it's`, 'tab-free; $(x)', 'héllo 世界 🚀']) {
      expect(hasControlChars(value)).toBe(false);
      expect(() => quoteShellArg(value)).not.toThrow();
    }
  });

  it.each([
    '\u0000',
    '\u0003',
    '\u000A',
    '\u001B',
    '\u001F',
    '\u007F',
    '\u0080',
    '\u0085',
    '\u009F',
  ])('refuses control character %j', char => {
    const value = `work${char}name`;
    expect(hasControlChars(value)).toBe(true);
    expect(() => quoteShellArg(value)).toThrow(RangeError);
    expect(stripControlChars(value)).toBe('workname');
  });
});
