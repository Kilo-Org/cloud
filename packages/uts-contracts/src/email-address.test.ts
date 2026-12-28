import { describe, expect, it } from 'vitest';
import { isGmailEmailDomain, normalizeEmail } from './email-address';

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

  it('canonicalizes IDN domains before Gmail normalization', () => {
    const gmail = 'gmail';
    const fullwidthGmail = [...gmail]
      .map(char => String.fromCharCode(char.charCodeAt(0) + 0xfee0))
      .join('');
    const unicodeDot = String.fromCharCode(0x3002);
    const expectedGmail = `ab@${gmail}.com`;

    expect(normalizeEmail('User@münchen.example.com')).toBe('user@xn--mnchen-3ya.example.com');
    expect(normalizeEmail('User@mu\u0308nchen.example.com')).toBe(
      'user@xn--mnchen-3ya.example.com'
    );
    expect(normalizeEmail(`User@münchen${unicodeDot}example.com`)).toBe(
      'user@xn--mnchen-3ya.example.com'
    );
    expect(normalizeEmail('User@xn--mnchen-3ya.example.com')).toBe(
      'user@xn--mnchen-3ya.example.com'
    );
    expect(normalizeEmail(`A.B+tag@${fullwidthGmail}.com`)).toBe(expectedGmail);
    expect(normalizeEmail(`A.B+tag@${gmail}${unicodeDot}com`)).toBe(expectedGmail);
    expect(normalizeEmail('User@xn--a.example.com')).toBe('user@xn--a.example.com');
    expect(normalizeEmail('User@münchen.example.com/path')).toBe('user@münchen.example.com/path');
  });
});

describe('normalizeEmail IDN consistency', () => {
  it('treats U-label and A-label spellings of the same domain identically', () => {
    expect(normalizeEmail('First.Last+tag@München.example.com')).toBe(
      normalizeEmail('First.Last+tag@xn--mnchen-3ya.example.com')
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
