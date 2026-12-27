import { describe, expect, it } from 'vitest';
import { canonicalizeEmailDomain, isGmailEmailDomain, normalizeEmail } from './email-address';

const IDN_DOMAIN = 'münchen.example.com';
const NFD_IDN_DOMAIN = 'mu\u0308nchen.example.com';
const UNICODE_DOT_IDN_DOMAIN = 'münchen。example.com';
const PUNYCODE_DOMAIN = 'xn--mnchen-3ya.example.com';
const FULLWIDTH_EXAMPLE_DOMAIN = 'ＥＸＡＭＰＬＥ．ＣＯＭ';
const FULLWIDTH_MAIL_DOMAIN = 'ｍａｉｌ．ｅｘａｍｐｌｅ．ｃｏｍ';
const NFD_EXAMPLE_DOMAIN = 'e\u0301xample.example.com';
const PUNYCODE_EXAMPLE_DOMAIN = 'xn--xample-9ua.example.com';
const MAIL_EXAMPLE_DOMAIN = 'mail.example.com';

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
    [`First.Last+tag@${IDN_DOMAIN}`, `first.last@${PUNYCODE_DOMAIN}`],
    [`user@${PUNYCODE_DOMAIN.toUpperCase()}`, `user@${PUNYCODE_DOMAIN}`],
    [`user@${NFD_IDN_DOMAIN}`, `user@${PUNYCODE_DOMAIN}`],
    [`user@${UNICODE_DOT_IDN_DOMAIN}`, `user@${PUNYCODE_DOMAIN}`],
    [`user@${NFD_EXAMPLE_DOMAIN}`, `user@${PUNYCODE_EXAMPLE_DOMAIN}`],
    [`User.Name+tag@${FULLWIDTH_EXAMPLE_DOMAIN}`, 'user.name@example.com'],
    [`user@${FULLWIDTH_MAIL_DOMAIN}`, `user@${MAIL_EXAMPLE_DOMAIN}`],
  ])('%j -> %j', (email, expected) => {
    expect(normalizeEmail(email)).toBe(expected);
  });
});

describe('canonicalizeEmailDomain', () => {
  it.each([
    ['Example.COM', 'example.com'],
    ['MÜnchen.example.com', 'xn--mnchen-3ya.example.com'],
    ['XN--MNCHEN-3YA.EXAMPLE.COM', 'xn--mnchen-3ya.example.com'],
    ['münchen。example.com', 'xn--mnchen-3ya.example.com'],
    ['mu\u0308nchen.example.com', 'xn--mnchen-3ya.example.com'],
    ['e\u0301xample.example.com', 'xn--xample-9ua.example.com'],
    ['ｅｘａｍｐｌｅ．ｃｏｍ', 'example.com'],
  ])('%j -> %j', (domain, expected) => {
    expect(canonicalizeEmailDomain(domain)).toBe(expected);
  });

  it.each([
    [' EXAMPLE.COM ', ' example.com '],
    ['\tmünchen.example.com', '\tmünchen.example.com'],
    ['münchen.example.com ', 'münchen.example.com '],
    ['münchen.example.com/path', 'münchen.example.com/path'],
    ['example.com:443', 'example.com:443'],
    ['user@example.com', 'user@example.com'],
    ['example.com?x=1', 'example.com?x=1'],
    ['example.com#frag', 'example.com#frag'],
    ['example.com\\path', 'example.com\\path'],
    ['example.com%20', 'example.com%20'],
    ['example.com/', 'example.com/'],
  ])('returns %j unchanged apart from case: %j', (domain, expected) => {
    expect(canonicalizeEmailDomain(domain)).toBe(expected);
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
