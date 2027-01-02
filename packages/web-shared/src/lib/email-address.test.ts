import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
  normalizeEmail,
} from '@kilocode/web-shared/lib/email-address';

describe('getLowerDomainFromEmail', () => {
  it.each([
    ['foo', null],
    ['a@', null],
    ['', null],
    ['@example.com', 'example.com'],
    ['A@Example.COM', 'example.com'],
    ['a@b@c.com', 'c.com'],
    ['user@gmail.com', 'gmail.com'],
  ])('%j -> %j', (email, expected) => {
    expect(getLowerDomainFromEmail(email)).toBe(expected);
  });

  it('canonicalizes IDN, NFD and Punycode domains to the same ASCII A-label', () => {
    expect(getLowerDomainFromEmail('user@MÜNCHEN.example.test')).toBe(
      'xn--mnchen-3ya.example.test'
    );
    expect(getLowerDomainFromEmail('user@mu\u0308nchen.example.test')).toBe(
      'xn--mnchen-3ya.example.test'
    );
    expect(getLowerDomainFromEmail('user@xn--mnchen-3ya.example.test')).toBe(
      'xn--mnchen-3ya.example.test'
    );
    expect(getLowerDomainFromEmail('user@münchen.example.test')).toBe(
      'xn--mnchen-3ya.example.test'
    );
  });
});

describe('normalizeEmail', () => {
  it.each([
    [' First.Last+tag@Example.COM ', 'first.last@example.com'],
    ['+local@example.com', '+local@example.com'],
    ['a.b+1@gmail.com', 'ab@gmail.com'],
    ['ab+2@googlemail.com', 'ab@gmail.com'],
    ['.@gmail.com', '.@gmail.com'],
    ['not-an-email', 'not-an-email'],
  ])('%j -> %j', (email, expected) => {
    expect(normalizeEmail(email)).toBe(expected);
  });

  it('canonicalizes compatibility-spelled domains', () => {
    expect(normalizeEmail('User@ｅｘａｍｐｌｅ.test')).toBe('user@example.test');
  });

  it('keeps delivered-address identity distinct', () => {
    expect(getDeliveredEmailAddress(' A.B+1@Gmail.com ')).toBe('a.b+1@gmail.com');
  });
});
