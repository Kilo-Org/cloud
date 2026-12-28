import { describe, expect, it } from 'vitest';
import { canonicalizeEmailDomain, normalizeSsoDomain } from './sso-domain';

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
    expect(normalizeSsoDomain('mu\u0308nchen.de')).toBe(punycode);
    expect(normalizeSsoDomain('münchen。de')).toBe(punycode);
    expect(normalizeSsoDomain(punycode)).toBe(punycode);
    expect(normalizeSsoDomain('MÜNCHEN.xn--mnchen-3ya.de')).toBe(
      'xn--mnchen-3ya.xn--mnchen-3ya.de'
    );
    expect(normalizeSsoDomain('münchen.de')).toBe(normalizeSsoDomain(punycode));
  });

  it('rejects malformed Punycode labels', () => {
    expect(normalizeSsoDomain('xn--a.com')).toBeNull();
    expect(normalizeSsoDomain('xn--a。com')).toBeNull();
    expect(normalizeSsoDomain('xn--9999999999.com')).toBeNull();
    expect(normalizeSsoDomain('xn---tda.com')).toBeNull();
    expect(normalizeSsoDomain('xn--tda.com')).toBe('xn--tda.com');
  });

  it('canonicalizes compatibility characters whose mapping is plain ASCII', () => {
    expect(normalizeSsoDomain('ｅｘａｍｐｌｅ.com')).toBe('example.com');
    expect(normalizeSsoDomain('ｅｘａｍｐｌｅ。com')).toBe('example.com');
  });

  it('canonicalizes combining-mark IDN labels to their A-label form', () => {
    expect(normalizeSsoDomain('example.भारत')).toBe('example.xn--h2brj9c');
    expect(normalizeSsoDomain('उदाहरण.भारत')).toBe('xn--p1b6ci4b4b3a.xn--h2brj9c');
  });

  it('rejects a label that exceeds 63 characters after Punycode encoding', () => {
    expect(normalizeSsoDomain(`${'ü'.repeat(58)}.de`)).toBeNull();
  });

  it('rejects URLs, paths, ports and user info', () => {
    expect(normalizeSsoDomain('https://münchen.de')).toBeNull();
    expect(normalizeSsoDomain('https://xn--mnchen-3ya.de')).toBeNull();
    expect(normalizeSsoDomain('münchen.de/path')).toBeNull();
    expect(normalizeSsoDomain('münchen.de:443')).toBeNull();
    expect(normalizeSsoDomain('user@münchen.example.com')).toBeNull();
  });
});

describe('canonicalizeEmailDomain', () => {
  it('lowercases and canonicalizes IDN forms to ASCII Punycode', () => {
    expect(canonicalizeEmailDomain('ACME.COM')).toBe('acme.com');
    expect(canonicalizeEmailDomain('MÜNCHEN.DE')).toBe('xn--mnchen-3ya.de');
    expect(canonicalizeEmailDomain('mu\u0308nchen.de')).toBe('xn--mnchen-3ya.de');
    expect(canonicalizeEmailDomain('ｇｍａｉｌ.com')).toBe('gmail.com');
    expect(canonicalizeEmailDomain('münchen。de')).toBe('xn--mnchen-3ya.de');
    expect(canonicalizeEmailDomain('example.भारत')).toBe('example.xn--h2brj9c');
    expect(canonicalizeEmailDomain('xn--mnchen-3ya.de')).toBe('xn--mnchen-3ya.de');
  });

  it('leaves malformed delimiters, whitespace, Punycode and overlong inputs unchanged', () => {
    for (const input of [
      'München.de/path',
      'München.de:443',
      'München.de?x',
      'München.de#frag',
      'München.de%2e',
      'user@München.de',
      ' München.de ',
      'xn--a.com',
      'xn--a。de',
      'xn--9999999999.com',
      'xn---tda.com',
    ]) {
      expect(canonicalizeEmailDomain(input)).toBe(input.toLowerCase());
    }

    const overlong = `${'Ü'.repeat(1100)}.de`;
    expect(overlong.length).toBeGreaterThan(1024);
    expect(canonicalizeEmailDomain(overlong)).toBe(overlong.toLowerCase());
  });
});
