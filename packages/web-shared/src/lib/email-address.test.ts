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
    ['User@München.example.com', 'xn--mnchen-3ya.example.com'],
    ['User@mu\u0308nchen.example.com', 'xn--mnchen-3ya.example.com'],
    ['User@xn--mnchen-3ya.example.com', 'xn--mnchen-3ya.example.com'],
    ['User@\uff4d\uff41\uff49\uff4c.example.com', 'mail.example.com'],
    ['User@münchen\u3002example.com', 'xn--mnchen-3ya.example.com'],
  ])('%j -> %j', (email, expected) => {
    expect(getLowerDomainFromEmail(email)).toBe(expected);
  });

  it('preserves surrounding whitespace while canonicalizing the domain', () => {
    const toFullwidth = (value: string) =>
      [...value]
        .map(char => String.fromCharCode(char === '.' ? 0xff0e : char.charCodeAt(0) + 0xfee0))
        .join('');

    expect(getLowerDomainFromEmail('User@München.example.com ')).toBe(
      'xn--mnchen-3ya.example.com '
    );
    expect(getLowerDomainFromEmail(`User@ ${toFullwidth('mail.example.com')} `)).toBe(
      ' mail.example.com '
    );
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
    expect(normalizeEmail('User@xn--mnchen-3ya.example.com')).toBe(
      'user@xn--mnchen-3ya.example.com'
    );
    expect(normalizeEmail(`A.B+tag@${fullwidthGmail}.com`)).toBe(expectedGmail);
    expect(normalizeEmail(`A.B+tag@${gmail}${unicodeDot}com`)).toBe(expectedGmail);
  });

  it('keeps delivered-address identity distinct', () => {
    expect(getDeliveredEmailAddress(' A.B+1@Gmail.com ')).toBe('a.b+1@gmail.com');
  });
});
