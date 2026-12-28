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
    ['A@MÜNCHEN.EXAMPLE.COM', 'xn--mnchen-3ya.example.com'],
    ['A@xn--mnchen-3ya.example.com', 'xn--mnchen-3ya.example.com'],
    ['A@ｅｘａｍｐｌｅ.com', 'example.com'],
    ['a@Example.COM ', 'example.com '],
    ['a@   ', '   '],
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
    ['First.Last+tag@MÜNCHEN.EXAMPLE.COM', 'first.last@xn--mnchen-3ya.example.com'],
    ['a.b+1@ｅｘａｍｐｌｅ.com', 'a.b@example.com'],
    ['not-an-email', 'not-an-email'],
  ])('%j -> %j', (email, expected) => {
    expect(normalizeEmail(email)).toBe(expected);
  });

  it('keeps delivered-address identity distinct', () => {
    expect(getDeliveredEmailAddress(' A.B+1@Gmail.com ')).toBe('a.b+1@gmail.com');
  });
});
