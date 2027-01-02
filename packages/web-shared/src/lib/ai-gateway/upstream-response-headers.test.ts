import { describe, it, expect } from '@jest/globals';
import {
  FORWARDED_UPSTREAM_HEADERS as CONTRACT_FORWARDED_UPSTREAM_HEADERS,
  RETRY_HEADERS as CONTRACT_RETRY_HEADERS,
} from '@kilocode/ai-gateway-secure-proxy-contracts';
import {
  FORWARDED_UPSTREAM_HEADERS,
  KILO_CREDITS_FALLBACK_HEADER,
  RETRY_HEADERS,
  getOutputHeaders,
  setKiloCreditsFallbackHeader,
  wrapInSafeNextResponse,
} from './upstream-response-headers';

describe('setKiloCreditsFallbackHeader', () => {
  it('marks a response that fell back to Kilo credits', () => {
    const response = setKiloCreditsFallbackHeader(new Response(null), true);

    expect(response.headers.get(KILO_CREDITS_FALLBACK_HEADER)).toBe('true');
  });

  it('omits the header when the request did not fall back', () => {
    const response = setKiloCreditsFallbackHeader(new Response(null), false);

    expect(response.headers.get(KILO_CREDITS_FALLBACK_HEADER)).toBeNull();
  });
});

describe('wrapInSafeNextResponse', () => {
  it.each<Record<string, string>>([{}, { 'content-type': '' }])(
    'labels an upstream body with the headers %j as plain text',
    async headers => {
      const html = new TextEncoder().encode('<script>alert(1)</script>');
      const response = wrapInSafeNextResponse(new Response(html, { headers }));

      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(await response.text()).toBe('<script>alert(1)</script>');
    }
  );

  it('adds no type to a response without a body', () => {
    const response = wrapInSafeNextResponse(new Response(null, { status: 204 }));

    expect(response.headers.get('content-type')).toBeNull();
  });
});

describe('getOutputHeaders', () => {
  it.each(['text/event-stream', 'text/event-stream; charset=utf-8', 'Text/Event-Stream'])(
    'prevents intermediary compression and caching of %s responses',
    contentType => {
      const response = new Response(null, {
        headers: { 'content-type': contentType, 'cache-control': 'public, max-age=3600' },
      });

      const headers = getOutputHeaders(response);

      expect(headers.get('content-type')).toBe(contentType);
      expect(headers.get('content-encoding')).toBe('identity');
      expect(headers.get('cache-control')).toBe('no-cache, no-transform');
      expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    }
  );

  it.each(['application/json', 'text/plain', 'text/event-stream-other'])(
    'prevents intermediary caching and compression of %s responses',
    contentType => {
      const headers = getOutputHeaders(
        new Response(null, { headers: { 'content-type': contentType } })
      );

      expect(headers.get('content-encoding')).toBe('identity');
      expect(headers.get('cache-control')).toBe('no-cache, no-transform');
    }
  );

  it.each([
    'text/html',
    'text/html; charset=utf-8',
    'image/svg+xml',
    'application/xhtml+xml',
    'text/html; x=application/json',
    'text/event-stream-other',
  ])('sends an upstream %s response as plain text', contentType => {
    const headers = getOutputHeaders(
      new Response('<script>alert(1)</script>', { headers: { 'content-type': contentType } })
    );

    expect(headers.get('content-type')).toBe('text/plain; charset=utf-8');
  });

  it.each(['application/json; charset=utf-8', 'application/problem+json', 'text/vtt'])(
    'keeps the upstream %s type',
    contentType => {
      const headers = getOutputHeaders(
        new Response(null, { headers: { 'content-type': contentType } })
      );

      expect(headers.get('content-type')).toBe(contentType);
    }
  );

  it('forwards only allowlisted upstream headers', () => {
    const headers = getOutputHeaders(
      new Response(null, {
        status: 429,
        headers: {
          date: 'Tue, 19 Dec 2026 00:00:00 GMT',
          'content-type': 'application/json',
          'request-id': 'req-1',
          'retry-after': '7',
          'retry-after-ms': '6500',
          'set-cookie': 'session=secret',
          'x-ratelimit-remaining-requests': '0',
        },
      })
    );

    expect(headers.get('date')).toBe('Tue, 19 Dec 2026 00:00:00 GMT');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('request-id')).toBe('req-1');
    expect(headers.get('retry-after')).toBe('7');
    expect(headers.get('retry-after-ms')).toBe('6500');
    expect(headers.get('set-cookie')).toBeNull();
    expect(headers.get('x-ratelimit-remaining-requests')).toBeNull();
  });

  it('uses the shared secure-proxy contract allowlist', () => {
    expect(RETRY_HEADERS).toBe(CONTRACT_RETRY_HEADERS);
    expect(FORWARDED_UPSTREAM_HEADERS).toBe(CONTRACT_FORWARDED_UPSTREAM_HEADERS);
  });
});
