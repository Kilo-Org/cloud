import { describe, expect, it, vi } from 'vitest';
import { compileSearchPattern } from './browser-tool-search-pattern';

const refused = { ok: false, unsafe: true };

const matches = (source: string, flags: string, text: string): boolean => {
  const pattern = compileSearchPattern(source, flags);

  return pattern.ok && pattern.test(text);
};

const matchesSequence = (source: string, flags: string, texts: readonly string[]): boolean[] => {
  const pattern = compileSearchPattern(source, flags);

  return texts.map(text => pattern.ok && pattern.test(text));
};

describe('search patterns', () => {
  it('refuses a nested repeat', () => {
    for (const source of ['(a+)+$', '(a|a)*$', '(a{1,})*$', '((a?){1,9}){5}$']) {
      expect(compileSearchPattern(source, 'u')).toStrictEqual(refused);
    }
  });

  it('reads a braced escape as a repeat where the flags make it one', () => {
    // Without the `u` flag these are the letters u, p and P, repeated without a bound.
    for (const letter of ['u', 'p', 'P']) {
      expect(compileSearchPattern(`(\\${letter}{1,})*$`, '')).toStrictEqual(refused);
    }

    expect(matches(String.raw`^\u{61}+$`, 'u', 'aaa')).toBe(true);
    expect(matches(String.raw`\p{Lu}+`, 'u', 'Total')).toBe(true);
    expect(matches(String.raw`^\u{3}$`, '', 'uuu')).toBe(true);
  });

  it('refuses exact repeats that multiply past the largest single one', () => {
    for (const source of [
      '((a{100}){100}){100}',
      '(((a{1000}){1000}){1000})',
      '((ab){40}){40}x*',
    ]) {
      expect(compileSearchPattern(source, 'u')).toStrictEqual(refused);
    }

    expect(matches(String.raw`^((\d{2}){2}-){2}\d{4}$`, 'u', '1234-5678-9012')).toBe(true);
  });

  it('counts a character escape as the one character it is', () => {
    for (const flags of ['', 'u']) {
      expect(matches(String.raw`^(\u0061){400}$`, flags, 'a'.repeat(400))).toBe(true);
      expect(matches(String.raw`^(\x61){600}$`, flags, 'a'.repeat(600))).toBe(true);
    }
  });

  it('refuses more unbounded repeats than the work bound allows, however many', () => {
    for (const count of [4, 170, 240]) {
      expect(compileSearchPattern(`${'a*'.repeat(count)}b`, 'u')).toStrictEqual(refused);
    }
  });

  it('runs ordinary patterns and reports an invalid one as such', () => {
    expect(matches(String.raw`Order #\d{4,8}.*total`, 'i', 'order #12345: Total')).toBe(true);
    expect(matches('a.*b.*c', 'u', 'a-b-d')).toBe(false);
    expect(compileSearchPattern('(', 'u')).toStrictEqual({ ok: false, unsafe: false });
  });

  it('does not count time spent between line tests against the search budget', () => {
    const now = vi
      .spyOn(performance, 'now')
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(1001)
      .mockReturnValueOnce(60_000)
      .mockReturnValueOnce(60_001);
    const results = matchesSequence('needle', 'i', ['needle', 'needle']);
    now.mockRestore();

    expect(results).toStrictEqual([true, true]);
  });
});
