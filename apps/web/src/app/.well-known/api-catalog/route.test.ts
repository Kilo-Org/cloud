import { AI_CATALOG_MEDIA_TYPE } from '@kilocode/uts-contracts';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { NextRequest } from 'next/server';
import { GET, HEAD, OPTIONS } from './route';

const API_CATALOG_MEDIA_TYPE =
  'application/linkset+json; profile="https://www.rfc-editor.org/rfc/rfc9727"';

describe('GET|HEAD|OPTIONS /.well-known/api-catalog', () => {
  it('serves the RFC 9727 linkset anchored at the configured app origin', async () => {
    const res = GET(new NextRequest('https://request-host.example/.well-known/api-catalog'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(API_CATALOG_MEDIA_TYPE);
    expect(res.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-expose-headers')).toContain('ETag');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    const etag = res.headers.get('etag');
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);

    const body = (await res.json()) as {
      linkset: Array<{
        anchor: string;
        'service-desc': Array<{ href: string; type: string }>;
        'service-doc': Array<{ href: string; type: string }>;
      }>;
    };
    expect(body).toEqual({
      linkset: [
        {
          anchor: APP_URL,
          'service-desc': [
            {
              href: `${APP_URL}/api/openapi.json`,
              type: 'application/json',
            },
            {
              href: `${APP_URL}/.well-known/ai-catalog.json`,
              type: AI_CATALOG_MEDIA_TYPE,
            },
          ],
          'service-doc': [
            {
              href: `${APP_URL}/api/docs`,
              type: 'text/html',
            },
          ],
        },
      ],
    });
    expect(body.linkset[0].anchor).not.toBe('https://request-host.example');
    expect(body.linkset[0]['service-desc']).toContainEqual({
      href: `${APP_URL}/api/openapi.json`,
      type: 'application/json',
    });
    expect(AI_CATALOG_MEDIA_TYPE).toBe('application/ai-catalog+json');
  });

  it('supports conditional requests and HEAD with the same ETag', async () => {
    const base = GET(new NextRequest('https://app.kilo.ai/.well-known/api-catalog'));
    const etag = base.headers.get('etag');

    for (const ifNoneMatch of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
      const notModified = GET(
        new NextRequest('https://app.kilo.ai/.well-known/api-catalog', {
          headers: { 'if-none-match': ifNoneMatch! },
        })
      );
      expect(notModified.status).toBe(304);
      expect(notModified.headers.get('etag')).toBe(etag);
      expect(notModified.headers.get('cache-control')).toBe('public, max-age=3600');
      expect(notModified.headers.get('access-control-allow-origin')).toBe('*');
      expect(notModified.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
      expect(notModified.headers.get('content-type')).toBeNull();
      expect(await notModified.text()).toBe('');
    }

    const mismatched = GET(
      new NextRequest('https://app.kilo.ai/.well-known/api-catalog', {
        headers: { 'if-none-match': '"other"' },
      })
    );
    expect(mismatched.status).toBe(200);

    const head = HEAD(new NextRequest('https://app.kilo.ai/.well-known/api-catalog'));
    expect(head.status).toBe(200);
    expect(head.headers.get('etag')).toBe(etag);
    expect(head.headers.get('content-type')).toBe(API_CATALOG_MEDIA_TYPE);
    expect(head.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(head.headers.get('access-control-allow-origin')).toBe('*');
    expect(head.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(await head.text()).toBe('');
  });

  it('answers CORS preflight with 204 and CORS headers', async () => {
    const preflight = OPTIONS();
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    expect(preflight.headers.get('access-control-allow-methods')).toContain('GET');
    expect(preflight.headers.get('access-control-allow-methods')).toContain('HEAD');
    expect(preflight.headers.get('access-control-allow-methods')).toContain('OPTIONS');
    expect(preflight.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(preflight.headers.get('cache-control')).toBeNull();
    expect(preflight.headers.get('etag')).toBeNull();
    expect(await preflight.text()).toBe('');
  });
});
