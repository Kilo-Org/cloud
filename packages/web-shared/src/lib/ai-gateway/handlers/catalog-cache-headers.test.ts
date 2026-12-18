import { describe, expect, test } from '@jest/globals';
import { catalogJsonResponse } from './catalog-cache-headers';

function request(headers?: Record<string, string>, method = 'GET') {
  return new Request('https://example.test/api/v1/models', { method, headers });
}

describe('catalogJsonResponse', () => {
  test('omits ETag and skips 304 handling for per-caller responses', async () => {
    const response = catalogJsonResponse(
      request({ 'If-None-Match': '*' }),
      { data: [] },
      { cacheScope: 'perCaller' }
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('ETag')).toBeNull();
    await expect(response.json()).resolves.toEqual({ data: [] });
  });

  test('hashes shared responses, measures UTF-8 bytes, and drops Content-Type on 304', async () => {
    const body = { text: 'café' };
    const payload = JSON.stringify(body);
    const initial = catalogJsonResponse(request(), body, { cacheScope: 'shared' });
    const etag = initial.headers.get('ETag');

    expect(initial.headers.get('Content-Length')).toBe(String(Buffer.byteLength(payload)));
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

    const notModified = catalogJsonResponse(request({ 'If-None-Match': etag ?? '' }), body, {
      cacheScope: 'shared',
    });

    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe('');
    expect(notModified.headers.get('ETag')).toBe(etag);
    expect(notModified.headers.get('Content-Length')).toBe(String(Buffer.byteLength(payload)));
    expect(notModified.headers.get('Content-Type')).toBeNull();
  });
});
