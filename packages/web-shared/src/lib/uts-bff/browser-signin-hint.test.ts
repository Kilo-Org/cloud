import {
  normalizeConnectionId,
  normalizeSignInDomain,
  signInRoutingHint,
  signInRoutingHintFromSearch,
} from './browser-signin-hint';

describe('normalizeConnectionId', () => {
  test('accepts a WorkOS connection id and drops malformed values', () => {
    const connection = 'conn_01E4ZCR3C56J083X43JQXF3JK5';
    expect(normalizeConnectionId(connection)).toBe(connection);
    for (const value of [
      null,
      undefined,
      '',
      'conn_',
      'conn_x',
      'organization',
      'conn_01E4ZCR3C56J083X43JQXF3JK5 ',
      'conn_01E4ZCR3C56J083X43JQXF3JK5/../x',
      'org_01E4ZCR3C56J083X43JQXF3JK5',
    ]) {
      expect(normalizeConnectionId(value)).toBeNull();
    }
  });
});

describe('normalizeSignInDomain', () => {
  test('lower-cases, trims, and accepts a company domain', () => {
    expect(normalizeSignInDomain('  ACme.COM.  ')).toBe('acme.com');
    expect(normalizeSignInDomain('@acme.com')).toBe('acme.com');
    expect(normalizeSignInDomain('sub.acme.co.uk')).toBe('sub.acme.co.uk');
  });

  test.each([
    'acme',
    'acme..com',
    '.acme.com',
    'http://acme.com',
    'acme.com/path',
    'user@acme.com',
    'a'.repeat(254),
    'acme.c',
    '',
  ])('drops an invalid domain: %p', value => {
    expect(normalizeSignInDomain(value)).toBeNull();
  });
});

describe('signInRoutingHint', () => {
  test('an explicit SSO request carries no domain', () => {
    expect(signInRoutingHint({ sso: 'true' })).toEqual({ sso: true, domain: null });
  });

  test('a domain implies the company form', () => {
    expect(signInRoutingHint({ domain: 'ACME.com' })).toEqual({
      sso: true,
      domain: 'acme.com',
    });
  });

  test('a bad domain is dropped, not forwarded', () => {
    expect(signInRoutingHint({ sso: 'true', domain: 'not a domain' })).toEqual({
      sso: true,
      domain: null,
    });
    expect(signInRoutingHint({ domain: 'javascript:alert(1)' })).toBeNull();
  });

  test('a malformed SSO value drops the whole hint', () => {
    expect(signInRoutingHint({ sso: 'yes' })).toBeNull();
  });

  test('no hint names nothing', () => {
    expect(signInRoutingHint({})).toBeNull();
  });
});

describe('signInRoutingHintFromSearch', () => {
  test('reads one value per name and drops a repeated one', () => {
    expect(signInRoutingHintFromSearch({ sso: 'true', domain: 'acme.com' })).toEqual({
      sso: true,
      domain: 'acme.com',
    });
    expect(signInRoutingHintFromSearch({ domain: ['acme.com', 'other.com'] })).toBeNull();
  });
});
