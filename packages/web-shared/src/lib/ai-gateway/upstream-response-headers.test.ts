import { describe, it, expect } from '@jest/globals';
import { getOutputHeaders } from './upstream-response-headers';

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
          'content-type': 'application/json',
          'retry-after': '7',
          'retry-after-ms': '6500',
          'set-cookie': 'session=secret',
          'x-ratelimit-remaining-requests': '0',
        },
      })
    );

    expect(headers.get('retry-after')).toBe('7');
    expect(headers.get('retry-after-ms')).toBe('6500');
    expect(headers.get('set-cookie')).toBeNull();
    expect(headers.get('x-ratelimit-remaining-requests')).toBeNull();
  });
});
