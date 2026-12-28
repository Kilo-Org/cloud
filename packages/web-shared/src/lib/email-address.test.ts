import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
  normalizeEmail,
} from '@kilocode/web-shared/lib/email-address';

const idnDomain = 'münchen.example';
const idnPunycode = 'xn--mnchen-3ya.example';
const address = (local: string, domain: string) => `${local}@${domain}`;

describe('getLowerDomainFromEmail', () => {
  it.each([
    ['foo', null],
    ['a@', null],
    ['', null],
    ['@example.com', 'example.com'],
    ['A@Example.COM', 'example.com'],
    ['a@b@c.com', 'c.com'],
    ['user@gmail.com', 'gmail.com'],
    [address('a', idnDomain), idnPunycode],
    [address('a', 'MÜNCHEN.EXAMPLE'), idnPunycode],
    [address('a', 'münchen。example'), idnPunycode],
    [address('a', 'münchen.example/path'), 'münchen.example/path'],
    [address('a', 'MÜNCHEN.example '), 'münchen.example '],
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
    [address(' First.Last+tag', 'MÜNCHEN.EXAMPLE'), address('first.last', idnPunycode)],
    [address('a.b+1', 'ｇｍａｉｌ.com'), address('ab', 'gmail.com')],
  ])('%j -> %j', (email, expected) => {
    expect(normalizeEmail(email)).toBe(expected);
  });

  it('keeps delivered-address identity distinct', () => {
    expect(getDeliveredEmailAddress(' A.B+1@Gmail.com ')).toBe('a.b+1@gmail.com');
    expect(getDeliveredEmailAddress(address(' User', 'München.EXAMPLE '))).toBe(
      address('user', 'münchen.example')
    );
  });
});
