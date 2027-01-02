import { describe, expect, it } from 'vitest';
import { decodePunycodeLabel, domainSpellingVariants, normalizeSsoDomain } from './sso-domain';

describe('normalizeSsoDomain', () => {
  it('trims, lowercases and validates ASCII domains', () => {
    expect(normalizeSsoDomain('  ACME.COM  ')).toBe('acme.com');
    expect(normalizeSsoDomain('sub.acme.example')).toBe('sub.acme.example');
    expect(normalizeSsoDomain('not a domain')).toBeNull();
    expect(normalizeSsoDomain('')).toBeNull();
  });

  it('canonicalizes Unicode and Punycode forms of an IDN to the same A-label', () => {
    const punycode = 'xn--mnchen-3ya.de';
    expect(normalizeSsoDomain('münchen.de')).toBe(punycode);
    expect(normalizeSsoDomain('MÜNCHEN.DE')).toBe(punycode);
    expect(normalizeSsoDomain(punycode)).toBe(punycode);
    expect(normalizeSsoDomain('MÜNCHEN.xn--mnchen-3ya.de')).toBe(
      'xn--mnchen-3ya.xn--mnchen-3ya.de'
    );
    expect(normalizeSsoDomain('münchen.de')).toBe(normalizeSsoDomain(punycode));
  });

  it('rejects malformed Punycode labels', () => {
    expect(normalizeSsoDomain('xn--a.com')).toBeNull();
    expect(normalizeSsoDomain('xn--9999999999.com')).toBeNull();
    expect(normalizeSsoDomain('xn---tda.com')).toBeNull();
    expect(normalizeSsoDomain('xn--tda.com')).toBe('xn--tda.com');
    expect(decodePunycodeLabel('xn--example-')).toBeNull();
    expect(decodePunycodeLabel('xn--abc')).toBeNull();
  });

  it('canonicalizes compatibility characters whose mapping is plain ASCII', () => {
    expect(normalizeSsoDomain('ｅｘａｍｐｌｅ.com')).toBe('example.com');
  });

  it('canonicalizes NFD spellings and combining-mark IDN TLDs', () => {
    expect(normalizeSsoDomain('mu\u0308nchen.de')).toBe('xn--mnchen-3ya.de');
    expect(normalizeSsoDomain('example.भारत')).toBe('example.xn--h2brj9c');
    expect(normalizeSsoDomain('EXAMPLE.भारत')).toBe('example.xn--h2brj9c');
    expect(normalizeSsoDomain('example.xn--h2brj9c')).toBe('example.xn--h2brj9c');
  });

  it('rejects numeric IPv4 coercion, percent-encoding and whitespace', () => {
    const hexCoercedIpv4 = ['0x7f', '0', '0', '1'].join('.');
    const decimalCoercedIpv4 = String(127 * 256 ** 3 + 1);
    expect(normalizeSsoDomain(hexCoercedIpv4)).toBeNull();
    expect(normalizeSsoDomain(decimalCoercedIpv4)).toBeNull();
    expect(normalizeSsoDomain('example%2Ecom')).toBeNull();
    expect(normalizeSsoDomain('exa mple.com')).toBeNull();
    expect(normalizeSsoDomain('example.com\\path')).toBeNull();
  });

  it('rejects a label that exceeds 63 characters after Punycode encoding', () => {
    expect(normalizeSsoDomain(`${'ü'.repeat(58)}.de`)).toBeNull();
  });

  it('lists compatibility preimages whose NFKC target is uppercase ASCII', () => {
    expect(normalizeSsoDomain('𝐄xample.test')).toBe('example.test');
    expect(normalizeSsoDomain('🄴xample.test')).toBe('example.test');
    expect(normalizeSsoDomain('ⓔxample.test')).toBe('example.test');
    const variants = new Set(domainSpellingVariants('example.test'));
    expect(variants).toContain('𝐄xample.test');
    expect(variants).toContain('🄴xample.test');
  });

  it('canonicalizes every emitted spelling and still rejects non-domain symbols', () => {
    for (const domain of [
      'example.test',
      'xn--mnchen-3ya.example.test',
      'xn--mnchen-3ya.xn--p1ai',
      'fi.example.test',
    ]) {
      for (const variant of domainSpellingVariants(domain)) {
        expect(normalizeSsoDomain(variant)).toBe(domain);
      }
    }
    expect(normalizeSsoDomain('😀.com')).toBeNull();
    expect(normalizeSsoDomain('example😀.com')).toBeNull();
  });

  it('lists partial, fullwidth, ligature and mixed IDN compatibility spellings', () => {
    const example = new Set(domainSpellingVariants('example.test'));
    expect(example).toContain('eｘample.ｔest');
    expect(example).toContain('eｘａmple.test');
    expect(example).toContain('eｘample.test');
    expect(example).toContain('ｅｘａｍｐｌｅ.test');
    expect(example).toContain('ｅｘａｍｐｌｅ.ｔｅｓｔ');
    expect(new Set(domainSpellingVariants('fi.example.test'))).toContain('ﬁ.example.test');
    const mixed = new Set(domainSpellingVariants('xn--mnchen-3ya.example.test'));
    expect(mixed).toContain('münchen.ｅｘａｍｐｌｅ.test');
    expect(mixed).toContain('münchen.eｘample.test');
    expect(mixed).toContain('münchen.eｘample.ｔest');
  });

  it('keeps every per-label IDN combination before falling back to targeted spellings', () => {
    const sixLabels = Array.from({ length: 6 }, () => 'xn--mnchen-3ya').join('.');
    const variants = new Set(domainSpellingVariants(sixLabels));
    const allNfc = Array.from({ length: 6 }, () => 'münchen').join('.');
    expect(variants).toContain(allNfc);
    expect(domainSpellingVariants(sixLabels, { compatibility: false })).toHaveLength(3 ** 6);

    const eightLabels = Array.from({ length: 8 }, () => 'xn--mnchen-3ya').join('.');
    const fallback = new Set(domainSpellingVariants(eightLabels));
    expect(fallback).toContain(Array.from({ length: 8 }, () => 'münchen').join('.'));
  });

  it('lists compatibility spellings for Unicode labels of canonical IDN domains', () => {
    const variants = new Set(domainSpellingVariants('xn--mnchen-3ya.example.test'));
    expect(variants).toContain('ｍünchen.example.test');
    expect(variants).toContain('münchen.ｅｘａｍｐｌｅ.ｔｅｓｔ');
  });

  it('rejects labels that start or end with a hyphen or have empty parts', () => {
    expect(normalizeSsoDomain('-münchen.de')).toBeNull();
    expect(normalizeSsoDomain('münchen-.de')).toBeNull();
    expect(normalizeSsoDomain('－münchen.de')).toBeNull();
    expect(normalizeSsoDomain('münchen－.de')).toBeNull();
    expect(normalizeSsoDomain('a－b.de')).toBe('a-b.de');
    expect(normalizeSsoDomain('example.ü')).toBeNull();
    expect(normalizeSsoDomain('example..测试')).toBeNull();
    expect(normalizeSsoDomain('.测试.de')).toBeNull();
    expect(normalizeSsoDomain('测试.de.')).toBeNull();
  });

  it('rejects URLs, paths, ports and user info', () => {
    expect(normalizeSsoDomain('https://münchen.de')).toBeNull();
    expect(normalizeSsoDomain('https://xn--mnchen-3ya.de')).toBeNull();
    expect(normalizeSsoDomain('münchen.de/path')).toBeNull();
    expect(normalizeSsoDomain('münchen.de:443')).toBeNull();
    expect(normalizeSsoDomain('user@münchen.de')).toBeNull();
  });
});
