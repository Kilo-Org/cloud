import { describe, expect, it } from 'vitest';

import {
  hasPunycodeLabel,
  normalizeSsoDomain,
  normalizeSsoEmailDomain,
  ssoDomainLookupCandidates,
  ssoDomainMatches,
} from './sso-domain';

describe('normalizeSsoDomain', () => {
  it('trims and lowercases a bare ASCII domain', () => {
    expect(normalizeSsoDomain('  ACME.COM  ')).toBe('acme.com');
  });

  it('canonicalizes Unicode IDNs and their punycode equivalents to the same A-label', () => {
    const expected = 'xn--mnchen-3ya.de';
    expect(normalizeSsoDomain('münchen.de')).toBe(expected);
    expect(normalizeSsoDomain('MÜNCHEN.DE')).toBe(expected);
    expect(normalizeSsoDomain('xn--mnchen-3ya.de')).toBe(expected);
    expect(normalizeSsoDomain('Xn--Mnchen-3ya.DE')).toBe(expected);
    expect(normalizeSsoDomain('münchen.de'.normalize('NFD'))).toBe(expected);
  });

  it('maps case variants through the same IDNA mapping instead of JS lowercasing', () => {
    const expected = 'example.xn--0xai';
    expect(normalizeSsoDomain('example.οΣ')).toBe(expected);
    expect(normalizeSsoDomain('example.οσ')).toBe(expected);
    expect(normalizeSsoDomain('Example.Οσ')).toBe(expected);
  });

  it('canonicalizes non-Latin IDNs and punycode TLDs', () => {
    expect(normalizeSsoDomain('例え.jp')).toBe('xn--r8jz45g.jp');
    expect(normalizeSsoDomain('example.xn--p1ai')).toBe('example.xn--p1ai');
  });

  it('rejects URLs, paths, ports, and malformed domains', () => {
    expect(normalizeSsoDomain('https://acme.com')).toBeNull();
    expect(normalizeSsoDomain('acme.com/path')).toBeNull();
    expect(normalizeSsoDomain('acme.com:443')).toBeNull();
    expect(normalizeSsoDomain('acme')).toBeNull();
    expect(normalizeSsoDomain('acme.c')).toBeNull();
    expect(normalizeSsoDomain('a..com')).toBeNull();
    expect(normalizeSsoDomain('-acme.com')).toBeNull();
    expect(normalizeSsoDomain('acme-.com')).toBeNull();
    expect(normalizeSsoDomain('   ')).toBeNull();
  });

  it('rejects IPv4 addresses including shorthand and hex forms', () => {
    expect(normalizeSsoDomain('127.0.0.1')).toBeNull();
    expect(normalizeSsoDomain('1.23')).toBeNull();
    expect(normalizeSsoDomain('0x7f.1')).toBeNull();
    expect(normalizeSsoDomain('0x7f.01')).toBeNull();
  });

  it('rejects invalid punycode and IDNA labels', () => {
    expect(normalizeSsoDomain('example.xn--')).toBeNull();
    expect(normalizeSsoDomain('example.xn--p1ai-')).toBeNull();
    expect(normalizeSsoDomain('\u200d.de')).toBeNull();
    expect(normalizeSsoDomain('a\u200d.de')).toBeNull();
    expect(normalizeSsoDomain('xn--a.com')).toBeNull();
    expect(normalizeSsoDomain('\u037a.com')).toBeNull();
  });

  it('rejects domains whose canonical ASCII form exceeds length bounds', () => {
    const longUnicodeLabel = 'ü'.repeat(60);
    expect(normalizeSsoDomain(`${longUnicodeLabel}.de`)).toBeNull();
    const labels = Array.from({ length: 6 }, () => 'ü'.repeat(40));
    expect(normalizeSsoDomain(`${labels.join('.')}.de`)).toBeNull();
  });

  it('looks up legacy stored unicode, compatibility, and decomposed rows alongside the A-label', () => {
    const expected = ssoDomainLookupCandidates('münchen.de');
    expect(expected).toEqual(
      expect.arrayContaining([
        'xn--mnchen-3ya.de',
        'münchen.de',
        'münchen.de'.normalize('NFD'),
        'ｍüｎｃｈｅｎ.ｄｅ',
      ])
    );
    expect(ssoDomainLookupCandidates('xn--mnchen-3ya.de').sort()).toEqual([...expected].sort());
    expect(ssoDomainLookupCandidates('MÜNCHEN.DE').sort()).toEqual([...expected].sort());
    expect(ssoDomainLookupCandidates('acme.com')).toEqual(['acme.com', 'ａｃｍｅ.ｃｏｍ']);
    expect(ssoDomainLookupCandidates('not a domain')).toEqual([]);
  });

  it('keeps the JS-lowercased final-sigma U-label as a legacy alias from every spelling', () => {
    const canonical = 'example.xn--0xai';
    const legacyFinalSigma = 'example.ος';
    const legacyNonFinalSigma = 'example.οσ';
    const fromUnicode = ssoDomainLookupCandidates('example.οΣ');
    const fromCanonical = ssoDomainLookupCandidates(canonical);

    expect(fromUnicode).toEqual(
      expect.arrayContaining([canonical, legacyFinalSigma, legacyNonFinalSigma])
    );
    expect([...fromCanonical].sort()).toEqual([...fromUnicode].sort());
    expect(ssoDomainLookupCandidates('Example.ΟΣ').sort()).toEqual([...fromCanonical].sort());
    expect(ssoDomainMatches(canonical, legacyFinalSigma)).toBe(true);
    expect(ssoDomainMatches(legacyFinalSigma, canonical)).toBe(true);
    expect(ssoDomainMatches(canonical, legacyNonFinalSigma)).toBe(true);
    expect(ssoDomainMatches(canonical, 'Example.COM')).toBe(false);
  });

  it('does not alias distinct IDNA2008 domains through case folding', () => {
    const sharpS = normalizeSsoDomain('straße.de');
    const doubleS = normalizeSsoDomain('strasse.de');
    const dotlessI = normalizeSsoDomain('kılo.com');
    const asciiI = normalizeSsoDomain('kilo.com');

    expect(sharpS).toBe('xn--strae-oqa.de');
    expect(doubleS).toBe('strasse.de');
    expect(dotlessI).toBe('xn--klo-jua.com');
    expect(asciiI).toBe('kilo.com');

    expect(ssoDomainLookupCandidates('straße.de')).not.toContain('strasse.de');
    expect(ssoDomainLookupCandidates(sharpS!)).not.toContain('strasse.de');
    expect(ssoDomainMatches('straße.de', 'strasse.de')).toBe(false);
    expect(ssoDomainMatches(sharpS!, doubleS!)).toBe(false);

    expect(ssoDomainLookupCandidates('kılo.com')).not.toContain('kilo.com');
    expect(ssoDomainLookupCandidates(dotlessI!)).not.toContain('kilo.com');
    expect(ssoDomainMatches('kılo.com', 'kilo.com')).toBe(false);
    expect(ssoDomainMatches(dotlessI!, asciiI!)).toBe(false);
  });

  it('normalizes an email domain from its raw spelling before lowercasing', () => {
    expect(normalizeSsoEmailDomain('user@example.ΟΣ')).toBe('example.xn--0xai');
    expect(normalizeSsoEmailDomain('user@EXAMPLE.COM')).toBe('example.com');
    expect(normalizeSsoEmailDomain('no-at-sign')).toBeNull();
    expect(normalizeSsoEmailDomain('user@')).toBeNull();
  });

  it('detects punycode labels for ASCII fast-path fallbacks', () => {
    expect(hasPunycodeLabel('xn--mnchen-3ya.de')).toBe(true);
    expect(hasPunycodeLabel('example.xn--p1ai')).toBe(true);
    expect(hasPunycodeLabel('acme.com')).toBe(false);
  });
});
