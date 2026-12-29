import { describe, expect, it } from 'vitest';
import { normalizeSsoDomain } from './sso-domain';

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

  it('applies UTS #46 case folding before lowercasing a trailing capital sigma', () => {
    expect(normalizeSsoDomain('example.ΟΣ')).toBe('example.xn--0xai');
    expect(normalizeSsoDomain('example.ος')).toBe('example.xn--0xag');
  });

  it('rejects malformed Punycode labels', () => {
    expect(normalizeSsoDomain('xn--a.com')).toBeNull();
    expect(normalizeSsoDomain('xn--9999999999.com')).toBeNull();
    expect(normalizeSsoDomain('xn---tda.com')).toBeNull();
    expect(normalizeSsoDomain('xn--tda.com')).toBe('xn--tda.com');
  });

  it('canonicalizes compatibility characters whose mapping is plain ASCII', () => {
    expect(normalizeSsoDomain('ｅｘａｍｐｌｅ.com')).toBe('example.com');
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
