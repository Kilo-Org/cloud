import { describe, expect, it } from 'vitest';

import {
  INVALID_DOMAIN_MESSAGE,
  OrganizationSSODomainSchema,
  isValidDomain,
  normalizeSsoDomain,
  ssoDomainStoredLookupKeys,
} from './sso-domain';

const ASCII_SSO_DOMAIN_REGEX =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$/;

describe('normalizeSsoDomain', () => {
  it('canonicalizes U-label and A-label IDNs to the same lowercase ASCII punycode', () => {
    for (const input of [
      'münchen.de',
      'MÜNCHEN.DE',
      'mu\u0308nchen.de',
      'xn--mnchen-3ya.de',
      'XN--MNCHEN-3YA.DE',
      'münchen。de',
      '  münchen.de  ',
    ]) {
      expect(normalizeSsoDomain(input), input).toBe('xn--mnchen-3ya.de');
    }

    expect(normalizeSsoDomain('example.рф')).toBe('example.xn--p1ai');
    expect(normalizeSsoDomain('example.xn--p1ai')).toBe('example.xn--p1ai');
  });

  it('uses UTS #46 case folding for context-sensitive letters', () => {
    expect(normalizeSsoDomain('ΑΒΣ.gr')).toBe('xn--mxac5c.gr');
    expect(normalizeSsoDomain('αβσ.gr')).toBe('xn--mxac5c.gr');
    expect(normalizeSsoDomain('STRAẞE.de')).toBe('xn--strae-oqa.de');
    expect(normalizeSsoDomain('straße.de')).toBe('xn--strae-oqa.de');
  });

  it('is idempotent and returns pure lowercase ASCII within DNS limits', () => {
    for (const input of ['münchen.de', 'example.рф', 'xn--mnchen-3ya.de', 'acme.com']) {
      const normalized = normalizeSsoDomain(input);
      expect(normalized).not.toBeNull();
      expect(normalizeSsoDomain(normalized!)).toBe(normalized);
      expect(normalized).toMatch(ASCII_SSO_DOMAIN_REGEX);
      expect(normalized!.length).toBeLessThanOrEqual(253);
      expect(normalized!.split('.').every(label => label.length <= 63)).toBe(true);
    }
  });

  it('rejects non-bare-domain inputs', () => {
    for (const input of [
      '',
      '   ',
      'https://acme.com',
      'acme.com/path',
      'acme.com\\path',
      'acme.com:443',
      'user@acme.com',
      'user:pass@acme.com',
      'acme.com?x=1',
      'acme.com#fragment',
      'acme%2ecom',
      'ac me.com',
      'ac\nme.com',
      'acme.com\u0000',
      '.acme.com',
      'acme.com.',
    ]) {
      expect(normalizeSsoDomain(input), JSON.stringify(input)).toBeNull();
    }
  });

  it('rejects IP literals', () => {
    for (const input of [
      '127.0.0.1',
      '1.2.3.45',
      '0x7f000001',
      '[::1]',
      '0x7f.0.0.1',
      '0177.0.0.1',
    ]) {
      expect(normalizeSsoDomain(input), input).toBeNull();
    }
  });

  it('rejects malformed punycode labels', () => {
    for (const input of ['xn--.de', 'xn--a.de', 'xn--abc-.de', 'xn--invalid-.de']) {
      expect(normalizeSsoDomain(input), input).toBeNull();
    }
  });

  it('rejects A-labels that decode to disallowed symbols or emoji', () => {
    expect(normalizeSsoDomain('♥.com')).toBeNull();
    expect(normalizeSsoDomain('xn--g6h.com')).toBeNull();
  });

  it('derives legacy stored lookup keys for U-label and A-label domains', () => {
    for (const input of ['münchen.de', 'xn--mnchen-3ya.de']) {
      const keys = ssoDomainStoredLookupKeys(input);
      expect(keys).toContain('xn--mnchen-3ya.de');
      expect(keys).toContain('münchen.de');
    }
    expect(ssoDomainStoredLookupKeys('acme.com')).toEqual(['acme.com']);
    expect(ssoDomainStoredLookupKeys('not a domain')).toEqual([]);
  });

  it('rejects IDNs whose A-label expansion exceeds DNS label or total length limits', () => {
    expect(normalizeSsoDomain(`${'ü'.repeat(60)}.de`)).toBeNull();
    const longTotal = Array.from({ length: 8 }, () => 'ü'.repeat(25)).join('.') + '.de';
    expect(normalizeSsoDomain(longTotal)).toBeNull();
  });
});

describe('OrganizationSSODomainSchema', () => {
  it('stores the canonical A-label for IDN domains', () => {
    expect(OrganizationSSODomainSchema.parse('MÜNCHEN.DE')).toBe('xn--mnchen-3ya.de');
    expect(OrganizationSSODomainSchema.parse('example.рф')).toBe('example.xn--p1ai');
  });

  it('rejects invalid domains with the shared message', () => {
    const result = OrganizationSSODomainSchema.safeParse('https://acme.com');
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe(INVALID_DOMAIN_MESSAGE);
  });
});

describe('isValidDomain', () => {
  it('preserves Unicode display-domain behavior', () => {
    expect(isValidDomain('münchen.de')).toBe(true);
    expect(isValidDomain('xn--mnchen-3ya.de')).toBe(true);
    expect(isValidDomain('https://acme.com')).toBe(false);
  });
});
