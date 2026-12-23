import { describe, expect, it } from 'vitest';
import { PATTERN_ISSUE_MESSAGES, patternSafetyIssue } from './pattern-safety';

describe('pattern safety', () => {
  it.each([
    '^issue\\.(opened|closed)$',
    'issue\\.(opened|closed)',
    '^https://example\\.com/issues/[0-9]+$',
    '^[a-z0-9-]+$',
    '(?:foo|bar)+',
    '^(?:true|false)$',
    '(\\d{1,3}\\.){3}\\d{1,3}',
    '^(a{1,3}){1,3}$',
    '^(ab){2,5}$',
    '^v\\d+\\.\\d+\\.\\d+(-[0-9a-z.]+)?$',
    '(?<year>\\d{4})-(?<month>\\d{2})',
    '\\p{L}+',
    '(?=.*foo)bar',
    'a{1,1000}',
    'a{2,}',
    'colou?r',
    'a+?',
    '[\\w.-]+',
    '[-a-z]',
    '(?:😀|😁)+',
    '[😀-😃]+',
    '^(?:cat|cow)+$',
    '^(?:foo|far)+$',
    '(?:(?:ab|ac)x)+',
    '(?:[ab]x|[ab]y)+',
    '^a{1,4}a{1,4}a{1,2}b$',
    '(a{1,2}a{1,4}){2}',
    '(?=a{1,4}a{1,4}b)x',
    '(?:ab)+a+',
    '^(?:\\d{3}-)?\\d{3}$',
    'a{1,4}b?a{1,4}',
    '(?:\\uD83D\\uDE00|😁)+',
    '[😀-\\uD83D\\uDE03]+',
    '[\\uD83D\\uDE00-\\uD83D\\uDE03]+',
    '(?:\\uD83D\\uDE00\\uD83D\\uDE01|\\uD83D\\uDE00\\uD83D\\uDE02)+',
    'a?'.repeat(6),
    '^(\\d+-)?\\d+$',
    '^(?=.*foo)[a-z]+$',
    '^(?=.*[A-Z])[a-zA-Z0-9]+$',
    '^(?=.*[a-z])(?=.*[0-9])[a-z0-9]{8,64}$',
    '^[a-z]+(?:(?=x)[0-9]+)$',
    '^(?:(?=a)[a-z]+)[0-9]+$',
    '^[a-z]+(?=[0-9]+)$',
    '^[a-z]+(?![0-9]+)$',
  ])('accepts %s', pattern => {
    expect(patternSafetyIssue(pattern)).toBeNull();
  });

  it.each([
    ['^(a+)+$', PATTERN_ISSUE_MESSAGES.nested],
    ['(a*)*', PATTERN_ISSUE_MESSAGES.nested],
    ['(a{1,3})+', PATTERN_ISSUE_MESSAGES.nested],
    ['(.*)+', PATTERN_ISSUE_MESSAGES.nested],
    ['(.*a){10}', PATTERN_ISSUE_MESSAGES.nested],
    ['([a-z]+-)+', PATTERN_ISSUE_MESSAGES.nested],
    ['^(?:[a-z]+\\.)+[a-z]{2,}$', PATTERN_ISSUE_MESSAGES.nested],
    ['((a{1,3}){1,3}){1,30}', PATTERN_ISSUE_MESSAGES.nested],
    ['^' + 'a+'.repeat(20) + 'b$', PATTERN_ISSUE_MESSAGES.nested],
    ['(?=a{1,4}a{1,4}a{1,4}a{1,4}b)x', PATTERN_ISSUE_MESSAGES.nested],
    ['a{1,4}a{1,4}a{1,5}b', PATTERN_ISSUE_MESSAGES.nested],
    ['(a{1,4}a{1,4}){2}', PATTERN_ISSUE_MESSAGES.nested],
    ['(a{1,8}a{1,8}){2}', PATTERN_ISSUE_MESSAGES.nested],
    ['a{1,100}(?:b{1,100})?a{1,100}', PATTERN_ISSUE_MESSAGES.nested],
    ['a{1,100}b?a{1,100}', PATTERN_ISSUE_MESSAGES.nested],
    ['a{1,100}b?a{1,100}b?a{1,100}', PATTERN_ISSUE_MESSAGES.nested],
    ['a?'.repeat(30) + 'a'.repeat(30), PATTERN_ISSUE_MESSAGES.nested],
    ['a?'.repeat(7), PATTERN_ISSUE_MESSAGES.nested],
    ['a{0,1}'.repeat(7), PATTERN_ISSUE_MESSAGES.nested],
    ['(?:a?){1}' + 'a?'.repeat(6), PATTERN_ISSUE_MESSAGES.nested],
    ['a?b?'.repeat(7), PATTERN_ISSUE_MESSAGES.nested],
    ['(?:ab)?'.repeat(7), PATTERN_ISSUE_MESSAGES.nested],
    ['(?:ab)?ab'.repeat(30) + 'x', PATTERN_ISSUE_MESSAGES.nested],
    ['(?:ab)+'.repeat(20) + 'x', PATTERN_ISSUE_MESSAGES.nested],
    ['(?:ab)?(?:ab)+'.repeat(10) + 'x', PATTERN_ISSUE_MESSAGES.nested],
    ['(?:abc)+a(?:bca)+b(?:cab)+c'.repeat(8) + 'x', PATTERN_ISSUE_MESSAGES.nested],
    ['(?:abc)?a(?:bca)?b(?:cab)?c'.repeat(8) + 'x', PATTERN_ISSUE_MESSAGES.nested],
    ['(?:a?a){32}x', PATTERN_ISSUE_MESSAGES.nested],
    ['(a{1,2}){32}x', PATTERN_ISSUE_MESSAGES.nested],
    ['(a{1,3}){21}x', PATTERN_ISSUE_MESSAGES.nested],
    ['((((((a{1,2}){1,2}){1,2}){1,2}){1,2}){1,2})x', PATTERN_ISSUE_MESSAGES.nested],
    ['(?:a|a)'.repeat(40) + 'b', PATTERN_ISSUE_MESSAGES.nested],
    ['(?:a|aa)'.repeat(40) + 'b', PATTERN_ISSUE_MESSAGES.nested],
    ['(?:a|a)c'.repeat(7) + 'x', PATTERN_ISSUE_MESSAGES.nested],
    ['(?:ab|ab)cd'.repeat(7) + 'x', PATTERN_ISSUE_MESSAGES.nested],
    [
      `(?:${Array.from({ length: 40 }, () => 'a').join('|')})`.repeat(6) + 'b',
      PATTERN_ISSUE_MESSAGES.nested,
    ],
    ['a?a?x'.repeat(30) + 'z', PATTERN_ISSUE_MESSAGES.nested],
    ['a{1,2}a{1,2}x'.repeat(30) + 'z', PATTERN_ISSUE_MESSAGES.nested],
    ['(?:abc)?a(?:bca)?x'.repeat(30) + 'z', PATTERN_ISSUE_MESSAGES.nested],
    ['(?:ab|ab)?(?:aa|aa)?(?:ab){1,5}', PATTERN_ISSUE_MESSAGES.nested],
    [
      Array.from({ length: 26 }, (_, i) => {
        const ch = String.fromCharCode(97 + i);
        return `${ch}?${ch}?`;
      }).join('') + '.Z',
      PATTERN_ISSUE_MESSAGES.nested,
    ],
    [
      Array.from('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN', ch => `(?:${ch}|${ch}|)`).join('') +
        '.!',
      PATTERN_ISSUE_MESSAGES.nested,
    ],
    [
      Array.from({ length: 26 }, (_, i) => {
        const ch = String.fromCharCode(97 + i);
        return `(?:${ch}?${ch}?)`;
      }).join('') + '.!',
      PATTERN_ISSUE_MESSAGES.nested,
    ],
    ['a+(?:(?=a+)c)', PATTERN_ISSUE_MESSAGES.nested],
    ['a?(?='.repeat(10) + 'b' + ')'.repeat(10), PATTERN_ISSUE_MESSAGES.nested],
    ['a?(?:(?='.repeat(30) + 'b' + '))'.repeat(30), PATTERN_ISSUE_MESSAGES.nested],
    ['(?=a+'.repeat(5) + 'b' + ')'.repeat(5), PATTERN_ISSUE_MESSAGES.nested],
    ['(?:(?=a+'.repeat(20) + 'b' + '))'.repeat(20), PATTERN_ISSUE_MESSAGES.nested],
    [
      '(?:a|a)(?=(?:b|b)(?=(?:c|c)(?=(?:d|d)(?=(?:e|e)(?=(?:f|f)(?=(?:g|g)x))))))',
      PATTERN_ISSUE_MESSAGES.nested,
    ],
    ['a?a?(?=b?b?(?=c?c?(?=d?d?x)))', PATTERN_ISSUE_MESSAGES.nested],
    [
      '(?:a|a)0(?=(?:b|b)1(?=(?:c|c)2(?=(?:d|d)3(?=(?:e|e)4(?=(?:f|f)5(?=(?:g|g)6))))))',
      PATTERN_ISSUE_MESSAGES.nested,
    ],
    ['(?:a|)'.repeat(7), PATTERN_ISSUE_MESSAGES.nested],
    ['a+a?', PATTERN_ISSUE_MESSAGES.nested],
    ['(a?)+', PATTERN_ISSUE_MESSAGES.nested],
    ['(a?)*', PATTERN_ISSUE_MESSAGES.nested],
    ['(a?){50}', PATTERN_ISSUE_MESSAGES.nested],
    ['(a?){2}', PATTERN_ISSUE_MESSAGES.nested],
    ['(?:a?b?)+', PATTERN_ISSUE_MESSAGES.nested],
    ['(?:a?b?){10}', PATTERN_ISSUE_MESSAGES.nested],
    ['(?:a{0,1}){20}', PATTERN_ISSUE_MESSAGES.nested],
    ['((a?)?)?', PATTERN_ISSUE_MESSAGES.nested],
    ['(a|a)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(a|aa)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(a|b|a)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(a|)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(\\s|\\s)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['((a|a)|b)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(?:(a|a)x)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(?:x(a|a))+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(?:😀|😀)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(?:\\uD83D\\uDE00|😀)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(?:😀|\\uD83D\\uDE00)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(?:\\uD83D\\uDE00|\\u{1F600})+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(?:[😀-\\uD83D\\uDE03]|😁)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(?:[\\uD83D\\uDE00-\\uD83D\\uDE03]|😂)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(?:[\\uD83D\\uDE00-😃]|😁)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(?:\\uD83D\\uDE00x|😀x)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(?:ab|abc)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(?:a|ab)+', PATTERN_ISSUE_MESSAGES.ambiguous],
    ['(a)\\1', PATTERN_ISSUE_MESSAGES.backreference],
    ['(a)\\1+', PATTERN_ISSUE_MESSAGES.backreference],
    ['(a)\\1?', PATTERN_ISSUE_MESSAGES.backreference],
    ['(a)\\1{2}', PATTERN_ISSUE_MESSAGES.backreference],
    ['(?<x>a)\\k<x>', PATTERN_ISSUE_MESSAGES.backreference],
    ['(?<x>a)\\k<x>+', PATTERN_ISSUE_MESSAGES.backreference],
  ])('refuses %s', (pattern, message) => {
    expect(patternSafetyIssue(pattern)).toBe(message);
  });

  it('accepts a deeply grouped pattern', () => {
    const pattern = '('.repeat(400) + 'a' + ')'.repeat(400);
    const started = Date.now();
    expect(patternSafetyIssue(pattern)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('accepts classes and escapes that are only narrowable by expansion', () => {
    for (const pattern of ['[\\d\\w]', '[^,]', '\\x41+\\u00e9', '\\cA', '[a-z\\-]+']) {
      expect(patternSafetyIssue(pattern)).toBeNull();
    }
  });
});
