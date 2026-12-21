import { describe, expect, it } from 'vitest';
import {
  FORWARDED_UPSTREAM_HEADERS,
  RETRY_HEADERS,
  SECURE_PROXY_BODY_KEY,
  SecureProxyRequestBodySchema,
  canonicalHttpsOrigin,
  isSecureProxyOrigin,
} from './index';

describe('canonicalHttpsOrigin', () => {
  it('returns an https origin unchanged', () => {
    expect(canonicalHttpsOrigin('https://secure-proxy.example.com')).toBe(
      'https://secure-proxy.example.com'
    );
    expect(canonicalHttpsOrigin('https://secure-proxy.example.com:8443')).toBe(
      'https://secure-proxy.example.com:8443'
    );
  });

  const credentials = ['user', 'pass'].join(':');
  it.each([
    ['an HTTP origin', 'http://secure-proxy.example.com'],
    ['a root path', 'https://secure-proxy.example.com/'],
    ['a non-root path', 'https://secure-proxy.example.com/api'],
    ['a query', 'https://secure-proxy.example.com?x=1'],
    ['a fragment', 'https://secure-proxy.example.com#x'],
    ['credentials', `https://${credentials}@secure-proxy.example.com`],
    ['an uppercase host', 'https://SECURE-PROXY.example.com'],
    ['the default port', 'https://secure-proxy.example.com:443'],
    ['a bare host', 'secure-proxy.example.com'],
    ['an empty value', ''],
  ])('rejects %s', (_description, value) => {
    expect(canonicalHttpsOrigin(value)).toBeNull();
  });
});

describe('isSecureProxyOrigin', () => {
  const origin = 'https://secure-proxy.example.com';

  it('matches any URL on the expected origin', () => {
    expect(isSecureProxyOrigin('https://secure-proxy.example.com/api/proxy', origin)).toBe(true);
    expect(isSecureProxyOrigin(origin, origin)).toBe(true);
  });

  it('matches nothing when the expected origin is unset or invalid', () => {
    const proxyUrl = 'https://secure-proxy.example.com/api/proxy';
    expect(isSecureProxyOrigin(proxyUrl, undefined)).toBe(false);
    expect(isSecureProxyOrigin(proxyUrl, '')).toBe(false);
    expect(isSecureProxyOrigin(proxyUrl, 'https://other.test')).toBe(false);
    expect(isSecureProxyOrigin(proxyUrl, `${origin}/api`)).toBe(false);
    expect(isSecureProxyOrigin(proxyUrl, 'http://secure-proxy.example.com')).toBe(false);
  });

  it('rejects a proxy URL off the expected origin or unparseable', () => {
    expect(isSecureProxyOrigin('https://attacker.example.com/api/proxy', origin)).toBe(false);
    const otherPort = 'https://secure-proxy.example.com:8443/api/proxy';
    expect(isSecureProxyOrigin(otherPort, origin)).toBe(false);
    expect(isSecureProxyOrigin('not a url', origin)).toBe(false);
  });
});

describe('forwarded upstream response headers', () => {
  it('derives the allowlist from the retry headers', () => {
    expect(RETRY_HEADERS).toEqual(['retry-after', 'retry-after-ms']);
    expect(FORWARDED_UPSTREAM_HEADERS).toEqual([
      'date',
      'content-type',
      'request-id',
      'retry-after',
      'retry-after-ms',
    ]);
  });
});

describe('SecureProxyRequestBodySchema', () => {
  it('keeps the request body next to the forward config', () => {
    const parsed = SecureProxyRequestBodySchema.parse({
      model: 'm',
      [SECURE_PROXY_BODY_KEY]: { url: 'https://llm.example.com/v1', headers: { a: 'b' } },
    });

    expect(parsed).toEqual({
      model: 'm',
      kilo_secure_proxy: { url: 'https://llm.example.com/v1', headers: { a: 'b' } },
    });
  });

  it.each([
    ['a missing config', { model: 'm' }],
    ['a non-HTTPS URL', { kilo_secure_proxy: { url: 'http://llm.example.com', headers: {} } }],
    ['missing headers', { kilo_secure_proxy: { url: 'https://llm.example.com' } }],
    [
      'non-string header values',
      { kilo_secure_proxy: { url: 'https://llm.example.com', headers: { a: 1 } } },
    ],
  ])('rejects %s', (_description, body) => {
    expect(SecureProxyRequestBodySchema.safeParse(body).success).toBe(false);
  });
});
