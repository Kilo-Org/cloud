import { describe, expect, it } from 'vitest';
import {
  canonicalizeEmailDomain,
  emailDomainSpellings,
  isGmailEmailDomain,
  normalizeEmail,
  normalizeEmailVariants,
  rawEmailSpellings,
} from './email-address';

describe('normalizeEmail', () => {
  it.each([
    [' First.Last+tag@Example.COM ', 'first.last@example.com'],
    ['+local@example.com', '+local@example.com'],
    ['a+b+c@example.com', 'a@example.com'],
    ['a.b+1@gmail.com', 'ab@gmail.com'],
    ['ab+2@googlemail.com', 'ab@gmail.com'],
    ['.@gmail.com', '.@gmail.com'],
    ['a.b@example.com', 'a.b@example.com'],
    ['not-an-email', 'not-an-email'],
    ['user@bücher.example.com', 'user@xn--bcher-kva.example.com'],
    ['USER@BÜCHER.EXAMPLE.COM', 'user@xn--bcher-kva.example.com'],
    ['user@xn--bcher-kva.example.com', 'user@xn--bcher-kva.example.com'],
    ['user@XN--BCHER-KVA.EXAMPLE.COM', 'user@xn--bcher-kva.example.com'],
    ['a.b+1@ｅｘａｍｐｌｅ.com', 'a.b@example.com'],
    ['user@sub.ｅｘａｍｐｌｅ.com', 'user@sub.example.com'],
    ['user@ΟΣ.example.com', 'user@xn--0xai.example.com'],
  ])('%j -> %j', (email, expected) => {
    expect(normalizeEmail(email)).toBe(expected);
  });
});

describe('canonicalizeEmailDomain', () => {
  it.each([
    ['bücher.example.com', 'xn--bcher-kva.example.com'],
    ['BÜCHER.EXAMPLE.COM', 'xn--bcher-kva.example.com'],
    ['xn--bcher-kva.example.com', 'xn--bcher-kva.example.com'],
    ['XN--BCHER-KVA.EXAMPLE.COM', 'xn--bcher-kva.example.com'],
    ['ｅｘａｍｐｌｅ.com', 'example.com'],
    ['example.ａｓｉａ', 'example.asia'],
    ['example。com', 'example.com'],
    ['Example.COM', 'example.com'],
    ['127.1', '127.1'],
    ['0x7f.1', '0x7f.1'],
    [' example.com', ' example.com'],
    ['example.com:443', 'example.com:443'],
    ['example.com/path', 'example.com/path'],
    ['example.com?x', 'example.com?x'],
    ['example.com#x', 'example.com#x'],
    ['user@example.com', 'user@example.com'],
    ['example.com\\path', 'example.com\\path'],
    ['example.ΟΣ', 'example.xn--0xai'],
    ['example.ΟΣ'.toLowerCase(), 'example.xn--0xag'],
    ['', ''],
  ])('%j -> %j', (domain, expected) => {
    expect(canonicalizeEmailDomain(domain)).toBe(expected);
  });
});

describe('email spelling helpers', () => {
  it('includes canonical, legacy raw, decoded U-label and compatibility address spellings', () => {
    expect(normalizeEmailVariants('user@xn--bcher-kva.example.com')).toEqual(
      expect.arrayContaining([
        'user@xn--bcher-kva.example.com',
        'user@bücher.example.com',
        'user@ｘｎ－－ｂｃｈｅｒ－ｋｖａ.example.com',
        'user@ｂüｃｈｅｒ.example.com',
      ])
    );
    expect(normalizeEmailVariants('User+tag@BÜCHER.example.com')).toEqual(
      expect.arrayContaining([
        'user@xn--bcher-kva.example.com',
        'user@bücher.example.com',
        'user@ｘｎ－－ｂｃｈｅｒ－ｋｖａ.example.com',
      ])
    );
    expect(normalizeEmailVariants('user@ΟΣ.example.com')).toEqual(
      expect.arrayContaining(['user@xn--0xai.example.com', 'user@οσ.example.com'])
    );
    expect(rawEmailSpellings('Alice@xn--bcher-kva.example.com')).toEqual(
      expect.arrayContaining([
        'alice@xn--bcher-kva.example.com',
        'alice@bücher.example.com',
        'alice@ｘｎ－－ｂｃｈｅｒ－ｋｖａ.example.com',
      ])
    );
    expect(emailDomainSpellings('mail.xn--bcher-kva.example.com')).toEqual([
      'mail.xn--bcher-kva.example.com',
      'mail.bücher.example.com',
    ]);
  });

  it('keeps compatibility spellings distinct from the canonical domain', () => {
    expect(emailDomainSpellings('ｅｘａｍｐｌｅ.com')).toEqual([
      'example.com',
      'ｅｘａｍｐｌｅ.com',
    ]);
  });

  it('treats fullwidth IDN and Greek uppercase spellings as equivalent compatibility forms', () => {
    expect(emailDomainSpellings('ｅｘａｍｐｌｅ.ΟΣ')).toEqual(
      expect.arrayContaining(['example.xn--0xai', 'ｅｘａｍｐｌｅ.ος', 'example.οσ'])
    );
    expect(emailDomainSpellings('example.xn--0xai')).toEqual(
      expect.arrayContaining(['example.xn--0xai', 'example.οσ', 'example.ος'])
    );
  });
});

describe('isGmailEmailDomain', () => {
  it.each([
    ['gmail.com', true],
    ['googlemail.com', true],
    ['GMAIL.COM', false],
    ['mygmail.com', false],
    ['example.com', false],
    [null, false],
    [undefined, false],
  ])('%j -> %j', (domain, expected) => {
    expect(isGmailEmailDomain(domain)).toBe(expected);
  });
});
