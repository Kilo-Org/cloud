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
  });

  it('lists equivalent stored spellings for IDN domains', () => {
    expect(new Set(normalizeEmailVariants('User@MÜNCHEN.example.test'))).toEqual(
      new Set([
        'user@xn--mnchen-3ya.example.test',
        'user@münchen.example.test',
        'user@mu\u0308nchen.example.test',
      ])
    );
    expect(new Set(normalizeEmailVariants('user@mu\u0308nchen.example.test'))).toEqual(
      new Set([
        'user@xn--mnchen-3ya.example.test',
        'user@münchen.example.test',
        'user@mu\u0308nchen.example.test',
      ])
    );
    expect(new Set(normalizeEmailVariants('user@münchen.xn--p1ai.example.test'))).toContain(
      'user@münchen.xn--p1ai.example.test'
    );
    expect(new Set(normalizeEmailVariants('user@xn--mnchen-3ya.xn--p1ai.example.test'))).toContain(
      'user@münchen.xn--p1ai.example.test'
    );
    expect(new Set(normalizeEmailVariants('user@example.test'))).toContain(
      'user@ｅｘａｍｐｌｅ.test'
    );
    expect(new Set(normalizeEmailVariants('user@example.com'))).toEqual(
      new Set([
        'user@example.com',
        'user@ｅｘａｍｐｌｅ.com',
        'user@example.ｃｏｍ',
        'user@ｅｘａｍｐｌｅ.ｃｏｍ',
      ])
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
