import { describe, expect, it } from 'vitest';

import { isValidDomain, normalizeSsoDomain, ssoDomainStoredForms } from './sso-domain';

describe('normalizeSsoDomain', () => {
  it('canonicalizes equivalent IDN spellings to the same lowercase ASCII punycode', () => {
    for (const input of [
      'münchen.de',
      'MÜNCHEN.DE',
      'mu\u0308nchen.de',
      '  MÜNCHEN.DE  ',
      'xn--mnchen-3ya.de',
      'XN--MNCHEN-3YA.DE',
    ]) {
      expect(normalizeSsoDomain(input), input).toBe('xn--mnchen-3ya.de');
    }
  });

  it('canonicalizes non-latin IDN domains', () => {
    expect(normalizeSsoDomain('例え.jp')).toBe('xn--r8jz45g.jp');
    expect(normalizeSsoDomain('example.xn--p1ai')).toBe('example.xn--p1ai');
  });

  it('preserves distinct final-sigma and normal-sigma A-labels', () => {
    expect(normalizeSsoDomain('Example.ΟΣ')).toBe('example.xn--0xag');
    expect(normalizeSsoDomain('example.ος')).toBe('example.xn--0xag');
    expect(normalizeSsoDomain('example.xn--0xag')).toBe('example.xn--0xag');
    expect(normalizeSsoDomain('example.οσ')).toBe('example.xn--0xai');
    expect(normalizeSsoDomain('example.xn--0xai')).toBe('example.xn--0xai');
  });

  it('canonicalizes non-canonical punycode labels to their UTS #46 A-label', () => {
    expect(normalizeSsoDomain('xn--MNCHEN-psa.de')).toBe('xn--mnchen-3ya.de');
    expect(normalizeSsoDomain('xn--munchen-gie.de')).toBe('xn--mnchen-3ya.de');
    expect(normalizeSsoDomain('xn--mi7ceg5a.com')).toBe('acme.com');
    expect(normalizeSsoDomain('xn--ph7ceg5a.com')).toBe('acme.com');
  });

  it('canonicalizes compatibility spellings that fold to ASCII', () => {
    expect(normalizeSsoDomain('ａｃｍｅ.ｃｏｍ')).toBe('acme.com');
    expect(normalizeSsoDomain('ﬁ.com')).toBe('fi.com');
  });

  it('keeps ASCII domains lowercase and rejects components of URLs', () => {
    expect(normalizeSsoDomain('  ACME.COM  ')).toBe('acme.com');
    for (const input of [
      'https://acme.com',
      'http://acme.com/path',
      'acme.com/path',
      'acme.com:443',
      'user@example.com',
      'acme.com?x=1',
      'acme.com#fragment',
      'acme.com.',
      'acme',
      'acme.c',
      '',
      '   ',
    ]) {
      expect(normalizeSsoDomain(input), input).toBeNull();
    }
  });

  it('rejects malformed punycode labels', () => {
    for (const input of [
      'acme.xn--',
      'acme.xn--invalid-.com',
      'acme.xn--a.com',
      'acme.xn--0.com',
      'acme.xn--9999999999999.com',
    ]) {
      expect(normalizeSsoDomain(input), input).toBeNull();
    }
  });

  it('rejects IPv4 numeric coercions', () => {
    for (const input of ['192.0.2.45', '127.0.0.1', '0177.0.0.01', '0x7f.01', '2130706433']) {
      expect(normalizeSsoDomain(input), input).toBeNull();
    }
  });

  it('rejects punycode-encoded labels and domains over DNS length limits', () => {
    const longLabel = 'ü'.repeat(63);
    expect(isValidDomain(`${longLabel}.de`)).toBe(true);
    expect(normalizeSsoDomain(`${longLabel}.de`)).toBeNull();

    const longDomain = `${Array.from({ length: 4 }, () => 'ü'.repeat(60)).join('.')}.de`;
    expect(longDomain.length).toBeLessThanOrEqual(253);
    expect(isValidDomain(longDomain)).toBe(true);
    expect(normalizeSsoDomain(longDomain)).toBeNull();
  });
});

describe('isValidDomain', () => {
  it('keeps accepting unicode IDN domains', () => {
    expect(isValidDomain('münchen.de')).toBe(true);
    expect(isValidDomain('例え.jp')).toBe(true);
  });
});

describe('ssoDomainStoredForms', () => {
  it('includes canonical punycode and legacy unicode stored spellings', () => {
    expect(ssoDomainStoredForms('MÜNCHEN.DE')).toEqual(['xn--mnchen-3ya.de', 'münchen.de']);
    expect(ssoDomainStoredForms('xn--mnchen-3ya.de')).toEqual(['xn--mnchen-3ya.de', 'münchen.de']);
    expect(ssoDomainStoredForms('example.xn--0xai')).toEqual(['example.xn--0xai', 'example.οσ']);
    expect(ssoDomainStoredForms('example.xn--0xag')).toEqual(['example.xn--0xag', 'example.ος']);
  });

  it('includes the legacy lowercase spelling of compatibility and final-sigma inputs', () => {
    expect(ssoDomainStoredForms('Example.ΟΣ')).toEqual(['example.xn--0xag', 'example.ος']);
    expect(ssoDomainStoredForms('example.ος')).toEqual(['example.xn--0xag', 'example.ος']);
    expect(ssoDomainStoredForms('ａｃｍｅ.ｃｏｍ')).toEqual(['acme.com', 'ａｃｍｅ.ｃｏｍ']);
  });
});
