import { describe, expect, it } from 'vitest';
import { OrganizationSSODomainSchema, hasPunycodeLabel, normalizeSsoDomain } from './sso-domain';

describe('normalizeSsoDomain', () => {
  it('canonicalizes unicode IDNs to lowercase ASCII Punycode', () => {
    expect(normalizeSsoDomain('münchen.de')).toBe('xn--mnchen-3ya.de');
    expect(normalizeSsoDomain('  MÜNCHEN.DE  ')).toBe('xn--mnchen-3ya.de');
    expect(normalizeSsoDomain('例え.jp')).toBe('xn--r8jz45g.jp');
  });

  it('canonicalizes mixed unicode and punycode labels to the same form', () => {
    expect(normalizeSsoDomain('münchen.xn--p1ai')).toBe('xn--mnchen-3ya.xn--p1ai');
    expect(normalizeSsoDomain('xn--mnchen-3ya.xn--p1ai')).toBe('xn--mnchen-3ya.xn--p1ai');
  });

  it('follows WHATWG IDNA case mapping for Greek sigma', () => {
    expect(normalizeSsoDomain('ΟΣ.test')).toBe('xn--0xai.test');
    expect(normalizeSsoDomain('οσ.test')).toBe('xn--0xai.test');
    expect(normalizeSsoDomain('ος.test')).toBe('xn--0xag.test');
  });

  it('maps compatibility labels that become ASCII to their canonical ASCII form', () => {
    expect(normalizeSsoDomain('ａｃｍｅ.test')).toBe('acme.test');
    expect(normalizeSsoDomain('ACME.test')).toBe('acme.test');
  });

  it('is idempotent on canonical and ASCII domains', () => {
    const canonical = normalizeSsoDomain('münchen.de');
    expect(canonical).toBe('xn--mnchen-3ya.de');
    expect(normalizeSsoDomain(canonical!)).toBe(canonical);
    expect(normalizeSsoDomain('  ACME.COM  ')).toBe('acme.com');
  });

  it('rejects URLs and invalid domains', () => {
    expect(normalizeSsoDomain('https://acme.com')).toBeNull();
    expect(normalizeSsoDomain('acme.com/path')).toBeNull();
    expect(normalizeSsoDomain('acme')).toBeNull();
    expect(normalizeSsoDomain('münchen')).toBeNull();
    expect(normalizeSsoDomain(`${'ü'.repeat(60)}.de`)).toBeNull();
  });
});

describe('hasPunycodeLabel', () => {
  it('detects an xn-- label', () => {
    expect(hasPunycodeLabel('example.xn--p1ai')).toBe(true);
    expect(hasPunycodeLabel('xn--mnchen-3ya.de')).toBe(true);
    expect(hasPunycodeLabel('acme.com')).toBe(false);
    expect(hasPunycodeLabel('example.xn--p1ai.com')).toBe(true);
  });
});

describe('OrganizationSSODomainSchema', () => {
  it('returns the canonical Punycode form for unicode input', () => {
    expect(OrganizationSSODomainSchema.parse('münchen.de')).toBe('xn--mnchen-3ya.de');
    expect(OrganizationSSODomainSchema.parse('MÜNCHEN.DE')).toBe('xn--mnchen-3ya.de');
  });

  it('accepts punycode input unchanged', () => {
    expect(OrganizationSSODomainSchema.parse('xn--mnchen-3ya.de')).toBe('xn--mnchen-3ya.de');
  });
});
