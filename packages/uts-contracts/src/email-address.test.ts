import { describe, expect, it } from 'vitest';
import {
  canonicalizeEmailDomain,
  emailAddressVariants,
  emailDomainVariants,
  isGmailEmailDomain,
  normalizeEmail,
  normalizedEmailVariants,
} from './email-address';

const address = (local: string, domain: string) => `${local}@${domain}`;
const shorthandIpv4 = ['127', '1'].join('.');
const fullwidthShorthand = ['１２７', '１'].join('.');

describe('canonicalizeEmailDomain', () => {
  it.each([
    ['münchen.example', 'xn--mnchen-3ya.example'],
    ['MÜNCHEN.EXAMPLE', 'xn--mnchen-3ya.example'],
    ['XN--MNCHEN-3YA.EXAMPLE', 'xn--mnchen-3ya.example'],
    ['xn--mnchen-3ya.example', 'xn--mnchen-3ya.example'],
    ['ｅｘａｍｐｌｅ.com', 'example.com'],
    ['example。com', 'example.com'],
    ['example．com', 'example.com'],
    ['example｡com', 'example.com'],
    ['Example.COM', 'example.com'],
    [shorthandIpv4, shorthandIpv4],
    ['123456', '123456'],
    [fullwidthShorthand, fullwidthShorthand],
    ['example.com ', 'example.com '],
    ['münchen.example/path', 'münchen.example/path'],
    ['münchen.example:443', 'münchen.example:443'],
    [address('user', 'münchen.example'), address('user', 'münchen.example')],
    ['münchen.example?query', 'münchen.example?query'],
    ['münchen.example#hash', 'münchen.example#hash'],
    ['münchen%2eexample', 'münchen%2eexample'],
    ['xn--a.com', 'xn--a.com'],
    ['münchen.example\u0000', 'münchen.example\u0000'],
    ['münchen.example\u0007', 'münchen.example\u0007'],
    ['münchen.example\u001f', 'münchen.example\u001f'],
    ['\u0001münchen.example', '\u0001münchen.example'],
    ['münchen\u000b.example', 'münchen\u000b.example'],
  ])('%j -> %j', (domain, expected) => {
    expect(canonicalizeEmailDomain(domain)).toBe(expected);
  });
});

describe('domain and address lookup variants', () => {
  it.each([
    ['xn--mnchen-3ya.example', 'münchen.example'],
    ['münchen.example', 'xn--mnchen-3ya.example'],
    ['example.com', 'example.com'],
  ])('includes both forms for %j', (domain, counterpart) => {
    expect(emailDomainVariants(domain)).toEqual(expect.arrayContaining([domain, counterpart]));
  });

  it('normalizes stored address spellings in both domain forms', () => {
    const variants = normalizedEmailVariants('First.Last+tag@xn--mnchen-3ya.example');
    expect(variants).toEqual(
      expect.arrayContaining(['first.last@xn--mnchen-3ya.example', 'first.last@münchen.example'])
    );
    expect(emailAddressVariants('First.Last+tag@xn--mnchen-3ya.example')).toEqual(
      expect.arrayContaining([
        'first.last+tag@xn--mnchen-3ya.example',
        'first.last+tag@münchen.example',
      ])
    );
  });
});

describe('normalizeEmail', () => {
  it.each([
    [' First.Last+tag@Example.COM ', 'first.last@example.com'],
    ['+local@example.com', '+local@example.com'],
    ['a+b+c@example.com', 'a@example.com'],
    ['a.b+1@gmail.com', 'ab@gmail.com'],
    ['ab+2@googlemail.com', 'ab@gmail.com'],
    ['.@gmail.com', '.@gmail.com'],
    ['a.b@example.com', 'a.b@example.com'],
    [address('First.Last+tag', 'MÜNCHEN.EXAMPLE'), address('first.last', 'xn--mnchen-3ya.example')],
    [address('user', 'münchen.example'), address('user', 'xn--mnchen-3ya.example')],
    [address('user', 'example。com'), address('user', 'example.com')],
    ['not-an-email', 'not-an-email'],
  ])('%j -> %j', (email, expected) => {
    expect(normalizeEmail(email)).toBe(expected);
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
