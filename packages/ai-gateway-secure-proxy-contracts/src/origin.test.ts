import { describe, expect, it } from 'vitest';
import { matchesCanonicalSecureProxyOrigin, parseCanonicalSecureProxyOrigin } from './origin';

const VALID = 'https://secure-proxy.test';
const VALID_WITH_PORT = 'https://secure-proxy.test:8443';

// The origin with synthetic userinfo, set through the URL API; `href` adds the root path, which is
// dropped so the credentials are the only difference from VALID.
const credentialed = new URL(VALID);
credentialed.username = 'user';
credentialed.password = 'pass';

const INVALID_ORIGINS = [
  'http://secure-proxy.test',
  'https://secure-proxy.test/',
  'https://secure-proxy.test/api',
  'https://secure-proxy.test?x=1',
  'https://secure-proxy.test#x',
  credentialed.href.slice(0, -1),
  'https://SECURE-PROXY.test',
  'https://secure-proxy.test:443',
  'secure-proxy.test',
  '',
];

describe('parseCanonicalSecureProxyOrigin', () => {
  it.each([VALID, VALID_WITH_PORT])('accepts the canonical origin %s', value => {
    expect(parseCanonicalSecureProxyOrigin(value)).toBe(value);
  });

  it.each(INVALID_ORIGINS)('rejects %j', value => {
    expect(parseCanonicalSecureProxyOrigin(value)).toBeNull();
  });

  it('rejects undefined', () => {
    expect(parseCanonicalSecureProxyOrigin(undefined)).toBeNull();
  });
});

describe('matchesCanonicalSecureProxyOrigin', () => {
  it('matches a proxy URL on exactly the expected origin', () => {
    expect(matchesCanonicalSecureProxyOrigin(VALID, `${VALID}/v1/chat`)).toBe(true);
    expect(matchesCanonicalSecureProxyOrigin(VALID_WITH_PORT, `${VALID_WITH_PORT}/v1`)).toBe(true);
  });

  it('rejects a proxy URL on another origin', () => {
    expect(matchesCanonicalSecureProxyOrigin(VALID, 'https://other.test/v1')).toBe(false);
    expect(matchesCanonicalSecureProxyOrigin(VALID, 'http://secure-proxy.test/v1')).toBe(false);
    expect(matchesCanonicalSecureProxyOrigin(VALID, 'not a url')).toBe(false);
  });

  it.each([...INVALID_ORIGINS, undefined])('rejects the expected origin %j', expected => {
    expect(matchesCanonicalSecureProxyOrigin(expected, `${VALID}/v1`)).toBe(false);
  });
});
