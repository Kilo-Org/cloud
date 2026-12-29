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
    ['user@bücher.example.com', 'xn--bcher-kva.example.com'],
    ['USER@BÜCHER.EXAMPLE.COM', 'xn--bcher-kva.example.com'],
    ['user@xn--bcher-kva.example.com', 'xn--bcher-kva.example.com'],
    ['user@ｅｘａｍｐｌｅ.com', 'example.com'],
    ['user@sub.ｅｘａｍｐｌｅ.com', 'sub.example.com'],
    [' user@Example.COM ', 'example.com '],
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
    ['user@bücher.example.com', 'user@xn--bcher-kva.example.com'],
    ['user@XN--BCHER-KVA.EXAMPLE.COM', 'user@xn--bcher-kva.example.com'],
    ['a.b+1@ｅｘａｍｐｌｅ.com', 'a.b@example.com'],
  ])('%j -> %j', (email, expected) => {
    expect(normalizeEmail(email)).toBe(expected);
  });

  it('keeps delivered-address identity distinct', () => {
    expect(getDeliveredEmailAddress(' A.B+1@Gmail.com ')).toBe('a.b+1@gmail.com');
  });
});
