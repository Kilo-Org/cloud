import { describe, expect, it } from 'vitest';

import {
  canonicalizeDomainToAscii,
  isValidDomain,
  normalizeSsoDomain,
  OrganizationSSODomainSchema,
} from './sso-domain';

describe('normalizeSsoDomain', () => {
  it.each([
    ['acme.com', 'acme.com'],
    ['  ACME.COM  ', 'acme.com'],
    ['münchen.de', 'xn--mnchen-3ya.de'],
    ['MÜNCHEN.DE', 'xn--mnchen-3ya.de'],
    ['mu\u0308nchen.de', 'xn--mnchen-3ya.de'],
    ['xn--mnchen-3ya.de', 'xn--mnchen-3ya.de'],
    ['example.рф', 'example.xn--p1ai'],
    ['example.ΣΣ', 'example.xn--4xaa'],
    ['example.σσ', 'example.xn--4xaa'],
    ['example.σς', 'example.xn--3xab'],
    ['münchen。de', 'xn--mnchen-3ya.de'],
  ])('%j -> %j', (input, expected) => {
    expect(normalizeSsoDomain(input)).toBe(expected);
  });

  it.each([
    ['https://acme.com'],
    ['acme.com/path'],
    ['acme'],
    ['acme.c'],
    ['１２７.１'],
    [''],
    ['   '],
  ])('rejects %j', input => {
    expect(normalizeSsoDomain(input)).toBeNull();
  });

  it('keeps display-domain validation unchanged', () => {
    expect(isValidDomain('münchen.de')).toBe(true);
    expect(isValidDomain('https://acme.com')).toBe(false);
  });

  it('rejects URL-like and IPv4-rewritten domains in the schema', () => {
    expect(OrganizationSSODomainSchema.safeParse('acme.com/path').success).toBe(false);
    expect(OrganizationSSODomainSchema.safeParse('１２７.１').success).toBe(false);
  });
});

describe('canonicalizeDomainToAscii', () => {
  it('rejects URL structural characters without stripping them', () => {
    expect(canonicalizeDomainToAscii('acme.com/path')).toBeNull();
    expect(canonicalizeDomainToAscii('acme.com:80')).toBeNull();
    expect(canonicalizeDomainToAscii('user@acme.com')).toBeNull();
    expect(canonicalizeDomainToAscii('acme .com')).toBeNull();
  });
});
