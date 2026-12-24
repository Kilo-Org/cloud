import { describe, expect, it } from 'vitest';

import {
  INVALID_DOMAIN_MESSAGE,
  OrganizationSSODomainSchema,
  canonicalStoredSsoDomainKey,
  isValidDomain,
  normalizeSsoDomain,
  ssoDomainLookupSpellings,
} from './sso-domain';

describe('normalizeSsoDomain', () => {
  it('canonicalizes every equivalent IDN spelling to one lowercase Punycode A-label', () => {
    for (const input of [
      'münchen.de',
      'MÜNCHEN.DE',
      'mu\u0308nchen.de',
      'münchen\u3002de',
      'xn--mnchen-3ya.de',
      'XN--MNCHEN-3YA.DE',
      '  MÜNCHEN.DE  ',
    ]) {
      expect(normalizeSsoDomain(input), input).toBe('xn--mnchen-3ya.de');
    }

    for (const input of ['example.рф', 'EXAMPLE.РФ', 'example.xn--p1ai', 'EXAMPLE.XN--P1AI']) {
      expect(normalizeSsoDomain(input), input).toBe('example.xn--p1ai');
    }
  });

  it('normalizes ordinary ASCII domains and accepts bounded punycode labels', () => {
    expect(normalizeSsoDomain('  Example.COM  ')).toBe('example.com');
    expect(normalizeSsoDomain('example.xn--p1ai')).toBe('example.xn--p1ai');
    expect(normalizeSsoDomain(`example.xn--${'a'.repeat(59)}`)).toBe(
      `example.xn--${'a'.repeat(59)}`
    );
  });

  it('rejects URLs, paths, ports, userinfo, and percent-encoding', () => {
    for (const input of [
      'https://acme.com',
      'acme.com/path',
      'acme.com?query=1',
      'acme.com#fragment',
      'acme.com:443',
      'user@example.test',
      'acme%2ecom',
      'acme.com\\path',
    ]) {
      expect(normalizeSsoDomain(input), input).toBeNull();
    }
  });

  it('rejects trailing dots, IPv4 addresses, whitespace, and control characters', () => {
    for (const input of [
      'acme.com.',
      'acme.com\u3002',
      ['127', '0', '0', '1'].join('.'),
      `0x7f.${['0', '0', '1'].join('.')}`,
      'ac me.com',
      'acme.com\n',
      'ac\u0000me.com',
      '',
      '   ',
    ]) {
      expect(normalizeSsoDomain(input), JSON.stringify(input)).toBeNull();
    }
  });

  it('rejects malformed and overlong Punycode labels', () => {
    for (const input of [
      'example.xn--',
      'xn--invalid---.com',
      'example.xn--p1ai-',
      `example.xn--${'a'.repeat(60)}`,
      `${'a'.repeat(64)}.com`,
      '-a.example.com',
      'a-.example.com',
      'example.c0m',
      'example.b',
    ]) {
      expect(normalizeSsoDomain(input), input).toBeNull();
    }
  });

  it('keeps isValidDomain Unicode display behavior for non-SSO company fields', () => {
    expect(isValidDomain('münchen.de')).toBe(true);
    expect(isValidDomain('例え.jp')).toBe(true);
  });

  it('includes legacy Unicode and canonical A-label spellings for stored-row lookup', () => {
    for (const input of [
      'münchen.de',
      'MÜNCHEN.DE',
      'mu\u0308nchen.de',
      'xn--mnchen-3ya.de',
      'XN--MNCHEN-3YA.DE',
    ]) {
      expect(ssoDomainLookupSpellings(input).sort(), input).toEqual(
        ['münchen.de', 'xn--mnchen-3ya.de'].sort()
      );
    }
    expect(ssoDomainLookupSpellings('example.рф').sort()).toEqual(
      ['example.рф', 'example.xn--p1ai'].sort()
    );
    expect(ssoDomainLookupSpellings('example.com')).toEqual(['example.com']);
    expect(canonicalStoredSsoDomainKey('münchen.de')).toBe('xn--mnchen-3ya.de');
  });

  it('canonicalizes through OrganizationSSODomainSchema', () => {
    expect(OrganizationSSODomainSchema.parse('MÜNCHEN.DE')).toBe('xn--mnchen-3ya.de');
    expect(OrganizationSSODomainSchema.parse('xn--mnchen-3ya.de')).toBe('xn--mnchen-3ya.de');
    expect(OrganizationSSODomainSchema.safeParse('example.xn--').success).toBe(false);
    const result = OrganizationSSODomainSchema.safeParse('https://acme.com');
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe(INVALID_DOMAIN_MESSAGE);
  });
});
