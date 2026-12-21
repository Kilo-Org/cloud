import { describe, it, expect } from '@jest/globals';
import {
  FORWARDED_UPSTREAM_HEADERS as CONTRACT_FORWARDED_UPSTREAM_HEADERS,
  RETRY_HEADERS as CONTRACT_RETRY_HEADERS,
} from '@kilocode/ai-gateway-secure-proxy-contracts';
import {
  FORWARDED_UPSTREAM_HEADERS,
  RETRY_HEADERS,
  getOutputHeaders,
} from './upstream-response-headers';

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
