import { describe, expect, it } from 'vitest';

import {
  matchesNormalizedSsoDomain,
  normalizeSsoDomain,
  ssoDomainStoredForms,
  ssoDomainsMatch,
} from './sso-domain';

describe('normalizeSsoDomain', () => {
  it('trims and lowercases bare ASCII domains', () => {
    expect(normalizeSsoDomain('  AcMe.CoM  ')).toBe('acme.com');
  });

  it('canonicalizes Unicode, mixed-case, NFD and Punycode forms to the same A-label', () => {
    for (const input of [
      'münchen.de',
      'MÜNCHEN.DE',
      'mu\u0308nchen.de',
      'xn--mnchen-3ya.de',
      'XN--MNCHEN-3YA.DE',
    ]) {
      expect(normalizeSsoDomain(input)).toBe('xn--mnchen-3ya.de');
    }
  });

  it('canonicalizes non-Latin U-labels and A-labels identically', () => {
    expect(normalizeSsoDomain('example.рф')).toBe('example.xn--p1ai');
    expect(normalizeSsoDomain('example.XN--P1AI')).toBe('example.xn--p1ai');
  });

  it('accepts canonical ASCII domains with Punycode TLDs', () => {
    expect(normalizeSsoDomain('example.xn--p1ai')).toBe('example.xn--p1ai');
    expect(normalizeSsoDomain('sub.acme.co.uk')).toBe('sub.acme.co.uk');
  });

  it('accepts NFD-decomposed labels ending in combining marks', () => {
    expect(normalizeSsoDomain('cafe\u0301.com')).toBe('xn--caf-dma.com');
  });

  it('accepts Unicode and Punycode labels ending in combining marks', () => {
    expect(normalizeSsoDomain('example.বাংলা')).toBe('example.xn--54b7fta0cc');
    expect(normalizeSsoDomain('example.xn--54b7fta0cc')).toBe('example.xn--54b7fta0cc');
    expect(normalizeSsoDomain('example.இந்தியா')).toBe('example.xn--xkc2dl3a5ee0h');
    expect(normalizeSsoDomain('ALİ.TR')).toBe('xn--ali-bec.tr');
    expect(normalizeSsoDomain('ali\u0307.tr')).toBe('xn--ali-bec.tr');
  });

  it('matches legacy Unicode stored forms to their canonical Punycode domain', () => {
    expect(ssoDomainStoredForms('xn--mnchen-3ya.de')).toContain('münchen.de');
    expect(ssoDomainStoredForms('example.xn--0xai')).toContain('example.οσ');
    expect(ssoDomainStoredForms('example.xn--0xai')).toContain('example.ος');
    expect(matchesNormalizedSsoDomain('münchen.de', 'xn--mnchen-3ya.de')).toBe(true);
    expect(matchesNormalizedSsoDomain('example.ος', 'example.xn--0xai')).toBe(true);
    expect(matchesNormalizedSsoDomain('example.com', 'example.net')).toBe(false);
  });

  it('does not fold a distinct domain into generated case variants', () => {
    expect(ssoDomainStoredForms('xn--strae-oqa.de')).toContain('straße.de');
    expect(ssoDomainStoredForms('xn--strae-oqa.de')).not.toContain('strasse.de');
    expect(matchesNormalizedSsoDomain('strasse.de', 'xn--strae-oqa.de')).toBe(false);
    expect(ssoDomainsMatch('strasse.de', 'xn--strae-oqa.de')).toBe(false);
    expect(ssoDomainsMatch('straße.de', 'xn--strae-oqa.de')).toBe(true);
  });

  it('matches compatibility forms and mixed decoded labels through canonicalization', () => {
    expect(matchesNormalizedSsoDomain('ａｃｍｅ.ｃｏｍ', 'acme.com')).toBe(true);
    expect(normalizeSsoDomain('ａｃｍｅ．ｃｏｍ')).toBe('acme.com');
    expect(normalizeSsoDomain('ａｃｍｅ｡ｃｏｍ')).toBe('acme.com');
    expect(normalizeSsoDomain('ａｃｍｅ－ｘ．ｃｏｍ')).toBe('acme-x.com');
    expect(matchesNormalizedSsoDomain('ſ.com', 's.com')).toBe(true);
    expect(
      matchesNormalizedSsoDomain('münchen.café.xn--p1ai', 'xn--mnchen-3ya.xn--caf-dma.xn--p1ai')
    ).toBe(true);
    expect(matchesNormalizedSsoDomain('example.ßς', 'example.xn--zca29l')).toBe(true);
    expect(matchesNormalizedSsoDomain('example.ßς', 'example.xn--zca49l')).toBe(true);
    expect(ssoDomainStoredForms('example.xn--zca49l')).toContain('example.ßς');
    expect(matchesNormalizedSsoDomain('example.ßΣ', 'example.xn--zca29l')).toBe(false);
    expect(ssoDomainsMatch('example.ßΣ', 'example.ßσ')).toBe(true);
    expect(ssoDomainsMatch('example.ßΣ', 'example.ßς')).toBe(true);
  });

  it('rejects oversized input before parsing it', () => {
    expect(normalizeSsoDomain(`a${'\u0301'.repeat(5000)}.com`)).toBeNull();
    expect(normalizeSsoDomain(`${'a'.repeat(2000)}.com`)).toBeNull();
  });

  it('matches legacy rows that mix Punycode and Unicode labels', () => {
    const forms = ssoDomainStoredForms('xn--mnchen-3ya.xn--p1ai');
    expect(forms).toContain('münchen.xn--p1ai');
    expect(forms).toContain('xn--mnchen-3ya.рф');
    expect(matchesNormalizedSsoDomain('münchen.xn--p1ai', 'xn--mnchen-3ya.xn--p1ai')).toBe(true);
  });

  it('keeps stored forms bounded for domains with many Punycode labels', () => {
    const labels = Array.from({ length: 13 }, () => 'xn--4ca');
    const forms = ssoDomainStoredForms([...labels, 'xn--p1ai'].join('.'));
    expect(forms).toContain([...labels.map(() => 'ä'), 'рф'].join('.'));
    expect(forms.length).toBeLessThanOrEqual(150);
  });

  it.each([
    ['scheme', 'https://acme.com'],
    ['path', 'acme.com/path'],
    ['port', 'acme.com:443'],
    ['userinfo', 'user@example.test'],
    ['query', 'acme.com?next=1'],
    ['fragment', 'acme.com#section'],
    ['backslash', 'acme.com\\path'],
    ['percent-encoding', 'acme%2Ecom'],
    ['embedded whitespace', 'ac me.com'],
    ['embedded control character', 'acme\u0000.com'],
    ['IPv4 literal', ['127', '0', '0', '1'].join('.')],
    ['IPv4 shorthand', ['127', '1'].join('.')],
    ['integer IPv4', '2130706433'],
    ['hex IPv4', ['0x7f', '0', '0', '1'].join('.')],
    ['single-character TLD', 'acme.c'],
    ['numeric TLD', 'acme.123'],
    ['invalid Punycode digit', 'xn--zz.de'],
    ['Punycode label decoding to a control character', 'xn--a.de'],
    ['hyphen-terminated Punycode label', 'xn--invalid-.de'],
    ['empty Punycode label', 'xn--.de'],
    ['single-character Unicode TLD', 'acme.ü'],
    ['missing TLD', 'localhost'],
    ['leading hyphen', '-acme.com'],
    ['trailing hyphen', 'acme-.com'],
    ['empty label', 'acme..com'],
    ['leading dot', '.acme.com'],
    ['trailing dot', 'acme.com.'],
    ['underscore', 'acme_sso.com'],
    ['A-label encoding a symbol', 'xn--e28h.com'],
    ['overlong label', `${'a'.repeat(64)}.com`],
    ['overlong Punycode label', `${'ü'.repeat(60)}.de`],
    ['overlong domain', `${Array.from({ length: 5 }, () => 'a'.repeat(63)).join('.')}.com`],
    ['blank', '   '],
    ['empty', ''],
  ])('rejects %s input', (_label, input) => {
    expect(normalizeSsoDomain(input)).toBeNull();
  });
});
