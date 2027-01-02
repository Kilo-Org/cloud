import { describe, expect, it } from 'vitest';
import { isGmailEmailDomain, normalizeEmail, normalizeEmailVariants } from './email-address';

describe('normalizeEmail', () => {
  it.each([
    [' First.Last+tag@Example.COM ', 'first.last@example.com'],
    ['+local@example.com', '+local@example.com'],
    ['a+b+c@example.com', 'a@example.com'],
    ['a.b+1@gmail.com', 'ab@gmail.com'],
    ['ab+2@googlemail.com', 'ab@gmail.com'],
    ['.@gmail.com', '.@gmail.com'],
    ['a.b@example.com', 'a.b@example.com'],
    ['not-an-email', 'not-an-email'],
  ])('%j -> %j', (email, expected) => {
    expect(normalizeEmail(email)).toBe(expected);
  });

  it('canonicalizes IDN, NFD and Punycode email domains to the same ASCII A-label', () => {
    expect(normalizeEmail('User@MÜNCHEN.example.test')).toBe('user@xn--mnchen-3ya.example.test');
    expect(normalizeEmail('User@mu\u0308nchen.example.test')).toBe(
      'user@xn--mnchen-3ya.example.test'
    );
    expect(normalizeEmail('User@xn--mnchen-3ya.example.test')).toBe(
      'user@xn--mnchen-3ya.example.test'
    );
  });

  it('canonicalizes compatibility-spelled domains', () => {
    expect(normalizeEmail('User@ｅｘａｍｐｌｅ.test')).toBe('user@example.test');
    expect(normalizeEmail('User@ＥＸＡＭＰＬＥ.example.test')).toBe('user@example.example.test');
    expect(normalizeEmail('User@🄴xample.test')).toBe('user@example.test');
    expect(normalizeEmail('User@ⓔxample.test')).toBe('user@example.test');
  });

  it('lists equivalent stored spellings for IDN domains', () => {
    const nfc = new Set(normalizeEmailVariants('User@MÜNCHEN.example.test'));
    expect(nfc).toContain('user@xn--mnchen-3ya.example.test');
    expect(nfc).toContain('user@münchen.example.test');
    expect(nfc).toContain('user@mu\u0308nchen.example.test');
    const nfd = new Set(normalizeEmailVariants('user@mu\u0308nchen.example.test'));
    expect(nfd).toContain('user@xn--mnchen-3ya.example.test');
    expect(nfd).toContain('user@münchen.example.test');
    expect(nfd).toContain('user@mu\u0308nchen.example.test');
    expect(new Set(normalizeEmailVariants('user@münchen.xn--p1ai.example.test'))).toContain(
      'user@münchen.xn--p1ai.example.test'
    );
    expect(new Set(normalizeEmailVariants('user@xn--mnchen-3ya.xn--p1ai.example.test'))).toContain(
      'user@münchen.xn--p1ai.example.test'
    );
    const compat = new Set(normalizeEmailVariants('user@example.test'));
    expect(compat).toContain('user@ｅｘａｍｐｌｅ.test');
    expect(compat).toContain('user@eｘample.test');
    expect(new Set(normalizeEmailVariants('user@fi.example.test'))).toContain(
      'user@ﬁ.example.test'
    );
    expect(new Set(normalizeEmailVariants('user@xn--mnchen-3ya.example.test'))).toContain(
      'user@münchen.ｅｘａｍｐｌｅ.test'
    );
    const exampleCom = new Set(normalizeEmailVariants('user@example.com'));
    for (const variant of [
      'user@example.com',
      'user@ｅｘａｍｐｌｅ.com',
      'user@example.ｃｏｍ',
      'user@ｅｘａｍｐｌｅ.ｃｏｍ',
      'user@eｘample.com',
    ]) {
      expect(exampleCom).toContain(variant);
    }
  });

  it('lists compatibility spellings whose NFKC target is uppercase ASCII', () => {
    const variants = new Set(normalizeEmailVariants('user@example.test'));
    expect(variants).toContain('user@𝐄xample.test');
    expect(variants).toContain('user@🄴xample.test');
    expect(variants).toContain('user@ⓔxample.test');
  });

  it('bounds Gmail spellings while keeping multi-dot compatibility variants', () => {
    const gmail = 'gmail.com';
    const compatGmail = 'ｇｍａｉｌ.com';
    const local = 'abcdefg';
    const variants = new Set(normalizeEmailVariants(`${local}@${gmail}`));
    expect(variants).toContain(`abc.d.efg@${compatGmail}`);
    expect(variants.size).toBeLessThanOrEqual(512);
    expect(normalizeEmailVariants(`${'a'.repeat(40)}@${gmail}`).length).toBeLessThanOrEqual(512);
  });

  it('lists dotted local-part variants for compatibility-spelled Gmail domains', () => {
    const gmail = 'gmail.com';
    const googlemail = 'googlemail.com';
    const compatGmail = 'ｇｍａｉｌ.com';
    const compatGooglemail = 'ｇｏｏｇｌｅｍａｉｌ.com';
    const canonical = new Set(normalizeEmailVariants(`ab@${gmail}`));
    expect(canonical).toContain(`a.b@${gmail}`);
    expect(canonical).toContain(`a.b@${compatGmail}`);
    expect(canonical).toContain(`a.b@${compatGooglemail}`);
    const compat = new Set(normalizeEmailVariants(`a.b@${compatGmail}`));
    expect(compat).toContain(`ab@${gmail}`);
    expect(compat).toContain(`a.b@${gmail}`);
    expect(compat).toContain(`a.b@${compatGmail}`);
    expect(compat).toContain(`a.b@${compatGooglemail}`);
    expect(new Set(normalizeEmailVariants(`ab@${googlemail}`))).toContain(
      `a.b@${compatGooglemail}`
    );
  });
});

describe('isGmailEmailDomain', () => {
  it.each([
    ['gmail.com', true],
    ['googlemail.com', true],
    ['GMAIL.COM', false],
    ['mygmail.com', false],
    ['example.com', false],
    [null, false],
    [undefined, false],
  ])('%j -> %j', (domain, expected) => {
    expect(isGmailEmailDomain(domain)).toBe(expected);
  });
});
