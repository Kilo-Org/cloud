import { describe, expect, it } from 'vitest';

import { hasControlChars, quoteShellArg } from './shell-quote';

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

  it('quotes printable Unicode', () => {
    expect(quoteShellArg('café ☕')).toBe("'café ☕'");
  });

  it.each(['\u0000', '\u0003', '\u001B', '\u001F', '\u007F', '\u0080', '\u009F'])(
    'detects and refuses control character %j',
    control => {
      const value = `work${control}session`;
      expect(hasControlChars(value)).toBe(true);
      expect(() => quoteShellArg(value)).toThrow(RangeError);
    }
  );

  it('accepts printable values without control characters', () => {
    expect(hasControlChars("a b 'c' ; café")).toBe(false);
  });
});
