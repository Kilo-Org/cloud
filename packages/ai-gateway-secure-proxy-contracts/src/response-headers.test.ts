import { describe, expect, it } from 'vitest';
import {
  FORWARDED_UPSTREAM_HEADERS,
  RETRY_HEADERS,
  getForwardedUpstreamHeaders,
} from './response-headers';

describe('getForwardedUpstreamHeaders', () => {
  it('forwards only allowlisted upstream headers and adds streaming protection', () => {
    const response = new Response(null, {
      status: 429,
      headers: {
        date: 'Tue, 19 Dec 2026 00:00:00 GMT',
        'content-type': 'application/json',
        'request-id': 'req-1',
        'retry-after': '7',
        'retry-after-ms': '6500',
        'set-cookie': 'session=secret',
        'cache-control': 'public, max-age=3600',
        'content-encoding': 'gzip',
      },
    });

    const headers = getForwardedUpstreamHeaders(response);

    expect(headers.get('date')).toBe('Tue, 19 Dec 2026 00:00:00 GMT');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('request-id')).toBe('req-1');
    expect(headers.get('retry-after')).toBe('7');
    expect(headers.get('retry-after-ms')).toBe('6500');
    expect(headers.get('content-encoding')).toBe('identity');
    expect(headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(headers.get('set-cookie')).toBeNull();
  });

  it('does not mutate the upstream response headers', () => {
    const response = new Response(null, {
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'public, max-age=3600',
        'content-encoding': 'gzip',
        'set-cookie': 'session=secret',
      },
    });

    const headers = getForwardedUpstreamHeaders(response);

    expect(headers).not.toBe(response.headers);
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(response.headers.get('set-cookie')).toBe('session=secret');
  });

  it('keeps the shared allowlist as the single source of truth', () => {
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
