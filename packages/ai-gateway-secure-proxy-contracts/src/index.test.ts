import { describe, expect, it } from 'vitest';
import {
  FORWARDED_UPSTREAM_HEADERS,
  INFERENCE_BODY_LIMIT,
  RETRY_HEADERS,
  SECURE_PROXY_BODY_KEY,
  SECURE_PROXY_MAX_REQUEST_BYTES,
  SecureProxyRequestBodySchema,
  UPSTREAM_STREAMING_PROTECTION_HEADERS,
  buildUpstreamOutputHeaders,
  isIpAddress,
  isPublicIp,
  normalizeUpstreamHostname,
} from './index';

describe('inference body limit', () => {
  it('shares the gateway limit and derives the secure proxy headroom from it', () => {
    expect(INFERENCE_BODY_LIMIT).toEqual({ maxBytes: 64 * 1024 * 1024, deadlineMs: 120_000 });
    expect(SECURE_PROXY_MAX_REQUEST_BYTES).toBe(65 * 1024 * 1024);
    expect(SECURE_PROXY_MAX_REQUEST_BYTES).toBe(INFERENCE_BODY_LIMIT.maxBytes + 1024 * 1024);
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

describe('buildUpstreamOutputHeaders', () => {
  it('forwards only allowlisted headers with streaming protection', () => {
    const source = new Response(null, {
      status: 429,
      headers: {
        date: 'Tue, 19 Dec 2026 00:00:00 GMT',
        'content-type': 'application/json',
        'request-id': 'req-1',
        'retry-after': '7',
        'retry-after-ms': '6500',
        'set-cookie': 'session=secret',
        'x-ratelimit-remaining-requests': '0',
        'cache-control': 'public, max-age=3600',
      },
    });

    const headers = buildUpstreamOutputHeaders(source);

    expect(headers.get('date')).toBe('Tue, 19 Dec 2026 00:00:00 GMT');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('request-id')).toBe('req-1');
    expect(headers.get('retry-after')).toBe('7');
    expect(headers.get('retry-after-ms')).toBe('6500');
    expect(headers.get('set-cookie')).toBeNull();
    expect(headers.get('x-ratelimit-remaining-requests')).toBeNull();
    expect(headers.get('content-encoding')).toBe('identity');
    expect(headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(UPSTREAM_STREAMING_PROTECTION_HEADERS).toEqual({
      'Content-Encoding': 'identity',
      'Cache-Control': 'no-cache, no-transform',
    });
    expect(source.headers.get('cache-control')).toBe('public, max-age=3600');
  });

  it('omits absent allowlisted headers', () => {
    const headers = buildUpstreamOutputHeaders(new Response(null));

    expect(headers.get('date')).toBeNull();
    expect(headers.get('content-type')).toBeNull();
    expect(headers.get('request-id')).toBeNull();
    expect(headers.get('retry-after')).toBeNull();
    expect(headers.get('retry-after-ms')).toBeNull();
    expect(headers.get('content-encoding')).toBe('identity');
    expect(headers.get('cache-control')).toBe('no-cache, no-transform');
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

describe('shared upstream IP and hostname policy helpers', () => {
  it('classifies public vs non-public IPv4 and IPv6 addresses', () => {
    expect(isIpAddress('104.18.2.115')).toBe(true);
    expect(isPublicIp('104.18.2.115')).toBe(true);
    expect(isPublicIp('2606:4700::6812:273')).toBe(true);
    expect(isPublicIp('127.0.0.1')).toBe(false);
    expect(isPublicIp('169.254.169.254')).toBe(false);
    expect(isPublicIp('100.64.0.1')).toBe(false);
    expect(isPublicIp('::1')).toBe(false);
    expect(isPublicIp('fd00:ec2::254')).toBe(false);
    expect(isPublicIp('2001:100::1')).toBe(false);
    expect(normalizeUpstreamHostname('LLM.Example.COM.')).toBe('llm.example.com');
  });
});
