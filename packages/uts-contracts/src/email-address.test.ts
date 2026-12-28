import { describe, expect, it } from 'vitest';
import { canonicalizeEmailDomain, isGmailEmailDomain, normalizeEmail } from './email-address';

const idnDomain = 'münchen.example';
const idnPunycode = 'xn--mnchen-3ya.example';
const address = (local: string, domain: string) => `${local}@${domain}`;

describe('canonicalizeEmailDomain', () => {
  const punycode = idnPunycode;

  it.each([
    ['münchen.example', punycode],
    ['mu\u0308nchen.example', punycode],
    ['MÜNCHEN.EXAMPLE', punycode],
    ['xn--mnchen-3ya.example', punycode],
    ['XN--MNCHEN-3YA.EXAMPLE', punycode],
    ['münchen。example', punycode],
    ['ｍünchen．example', punycode],
    ['MÜNCHEN.xn--mnchen-3ya.example', 'xn--mnchen-3ya.xn--mnchen-3ya.example'],
    ['ｅｘａｍｐｌｅ.ｃｏｍ', 'example.com'],
    ['Example.COM', 'example.com'],
  ])('%j -> %j', (domain, expected) => {
    expect(canonicalizeEmailDomain(domain)).toBe(expected);
  });

  it.each(['xn--a.example', 'xn---tda.example', 'xn--9999999999.example'])(
    'leaves malformed Punycode %j unchanged without throwing',
    domain => {
      expect(canonicalizeEmailDomain(domain)).toBe(domain);
    }
  );

  it.each([
    'münchen.example/path',
    'münchen.example:443',
    'münchen.example?query',
    'münchen.example#hash',
    address('user', idnDomain),
    'münchen.example\\path',
    'münchen.example%20',
    '[münchen.example]',
    ' münchen.example',
    'münchen.example ',
    'münchen.example\t',
    'münchen.example\u0000',
    'münchen.example\u0085',
    'münchen.example／path',
    'münchen.example：443',
  ])('never strips or truncates URL-like or control-character input %j', domain => {
    expect(canonicalizeEmailDomain(domain)).toBe(domain.toLowerCase());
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
    ['not-an-email', 'not-an-email'],
    [address(' First.Last+tag', 'MÜNCHEN.EXAMPLE'), address('first.last', idnPunycode)],
    [address('user', 'mu\u0308nchen.example'), address('user', idnPunycode)],
    [address('user', idnPunycode), address('user', idnPunycode)],
    [address('a.b+1', 'ｇｍａｉｌ.com'), address('ab', 'gmail.com')],
    [address('a.b+1', 'gmail。com'), address('ab', 'gmail.com')],
    [address('ab+2', 'googlemail。com'), address('ab', 'gmail.com')],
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
