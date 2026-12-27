import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
  normalizeEmail,
} from '@kilocode/web-shared/lib/email-address';

const IDN_DOMAIN = 'münchen.example.com';
const NFD_IDN_DOMAIN = 'mu\u0308nchen.example.com';
const UNICODE_DOT_IDN_DOMAIN = 'münchen。example.com';
const PUNYCODE_DOMAIN = 'xn--mnchen-3ya.example.com';
const FULLWIDTH_EXAMPLE_DOMAIN = 'ＥＸＡＭＰＬＥ．ＣＯＭ';

describe('getLowerDomainFromEmail', () => {
  it.each([
    ['foo', null],
    ['a@', null],
    ['', null],
    ['@example.com', 'example.com'],
    ['A@Example.COM', 'example.com'],
    ['a@b@c.com', 'c.com'],
    ['user@gmail.com', 'gmail.com'],
    [`user@${IDN_DOMAIN}`, PUNYCODE_DOMAIN],
    [`user@${PUNYCODE_DOMAIN.toUpperCase()}`, PUNYCODE_DOMAIN],
    [`user@${NFD_IDN_DOMAIN}`, PUNYCODE_DOMAIN],
    [`user@${UNICODE_DOT_IDN_DOMAIN}`, PUNYCODE_DOMAIN],
    [`user@${FULLWIDTH_EXAMPLE_DOMAIN}`, 'example.com'],
    [' user@example.com ', 'example.com '],
  ])('%j -> %j', (email, expected) => {
    expect(getLowerDomainFromEmail(email)).toBe(expected);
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
    [`User.Name+tag@${IDN_DOMAIN}`, `user.name@${PUNYCODE_DOMAIN}`],
    [`user@${UNICODE_DOT_IDN_DOMAIN}`, `user@${PUNYCODE_DOMAIN}`],
    [`User.Name+tag@${FULLWIDTH_EXAMPLE_DOMAIN}`, 'user.name@example.com'],
  ])('%j -> %j', (email, expected) => {
    expect(normalizeEmail(email)).toBe(expected);
  });

  it('keeps delivered-address identity distinct', () => {
    expect(getDeliveredEmailAddress(' A.B+1@Gmail.com ')).toBe('a.b+1@gmail.com');
  });
});
