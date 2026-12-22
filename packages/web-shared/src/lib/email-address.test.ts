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
    ['user@münchen.de', 'xn--mnchen-3ya.de'],
    ['user@xn--mnchen-3ya.de', 'xn--mnchen-3ya.de'],
    ['user@MÜNCHEN.DE', 'xn--mnchen-3ya.de'],
    ['user@mu\u0308nchen.de', 'xn--mnchen-3ya.de'],
    ['user@example.рф', 'example.xn--p1ai'],
    ['user@example.ΣΣ', 'example.xn--4xaa'],
    ['user@example.σσ', 'example.xn--4xaa'],
    ['user@example.σς', 'example.xn--3xab'],
    ['user@spam。shop', 'spam.shop'],
    ['user@example。com', 'example.com'],
    ['user@example.com/path', 'example.com/path'],
    ['a@ Example.com', ' example.com'],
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
    ['a.b+1@gmail。com', 'ab@gmail.com'],
    ['user@münchen.de', 'user@xn--mnchen-3ya.de'],
    ['user@example.ΣΣ', 'user@example.xn--4xaa'],
    ['user@example.σσ', 'user@example.xn--4xaa'],
    ['user@example.σς', 'user@example.xn--3xab'],
    ['user@xn--mnchen-3ya.de', 'user@xn--mnchen-3ya.de'],
    ['user@mu\u0308nchen.de', 'user@xn--mnchen-3ya.de'],
    ['.@gmail.com', '.@gmail.com'],
    ['not-an-email', 'not-an-email'],
  ])('%j -> %j', (email, expected) => {
    expect(normalizeEmail(email)).toBe(expected);
  });

  it('keeps delivered-address identity distinct', () => {
    expect(getDeliveredEmailAddress(' A.B+1@Gmail.com ')).toBe('a.b+1@gmail.com');
  });
});
