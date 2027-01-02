import { describe, expect, it } from 'vitest';
import { decodePunycodeLabel, normalizeSsoDomain } from './sso-domain';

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

  it('rejects URLs, paths, ports and user info', () => {
    expect(normalizeSsoDomain('https://münchen.de')).toBeNull();
    expect(normalizeSsoDomain('https://xn--mnchen-3ya.de')).toBeNull();
    expect(normalizeSsoDomain('münchen.de/path')).toBeNull();
    expect(normalizeSsoDomain('münchen.de:443')).toBeNull();
    expect(normalizeSsoDomain('user@münchen.de')).toBeNull();
  });
});
