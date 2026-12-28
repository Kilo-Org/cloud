import {
  canonicalDeliveredEmailAddress,
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
  normalizeEmail,
  sameDeliveredEmailAddress,
} from '@kilocode/web-shared/lib/email-address';

const address = (local: string, domain: string) => `${local}@${domain}`;
const shorthandIpv4 = ['127', '1'].join('.');
const fullwidthShorthand = ['１２７', '１'].join('.');

describe('getLowerDomainFromEmail', () => {
  it.each([
    ['foo', null],
    ['a@', null],
    ['', null],
    ['@example.com', 'example.com'],
    ['A@Example.COM', 'example.com'],
    ['a@b@c.com', 'c.com'],
    ['user@gmail.com', 'gmail.com'],
    [address('User', 'München.EXAMPLE'), 'xn--mnchen-3ya.example'],
    [address('user', 'xn--mnchen-3ya.example'), 'xn--mnchen-3ya.example'],
    [address('user', 'ｅｘａｍｐｌｅ.com'), 'example.com'],
    [address('user', 'example。com'), 'example.com'],
    [address('user', 'Example.COM '), 'example.com '],
    [address('user', shorthandIpv4), shorthandIpv4],
    [address('user', fullwidthShorthand), fullwidthShorthand],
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
    [address('First.Last+tag', 'MÜNCHEN.EXAMPLE'), address('first.last', 'xn--mnchen-3ya.example')],
    [address('user', 'example。com'), address('user', 'example.com')],
    ['not-an-email', 'not-an-email'],
  ])('%j -> %j', (email, expected) => {
    expect(normalizeEmail(email)).toBe(expected);
  });

  it('keeps delivered-address identity distinct', () => {
    expect(getDeliveredEmailAddress(' A.B+1@Gmail.com ')).toBe('a.b+1@gmail.com');
  });

  it('compares delivered addresses across domain spelling variants', () => {
    expect(canonicalDeliveredEmailAddress(' Member+tag@MÜNCHEN.example ')).toBe(
      'member+tag@xn--mnchen-3ya.example'
    );
    expect(
      sameDeliveredEmailAddress('member@münchen.example', 'member@xn--mnchen-3ya.example')
    ).toBe(true);
    expect(
      sameDeliveredEmailAddress('member+tag@münchen.example', 'member@xn--mnchen-3ya.example')
    ).toBe(false);
  });
});
