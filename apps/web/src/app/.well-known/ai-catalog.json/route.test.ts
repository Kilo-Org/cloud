import { NextRequest } from 'next/server';
import { GET, HEAD, OPTIONS } from './route';

describe('GET|HEAD|OPTIONS /.well-known/ai-catalog.json', () => {
  it('serves the SEP-2127 AI Catalog pointing to https://mcp.kiloapps.io/mcp/server-card with CORS, ETag, and 304 support', async () => {
    const res = GET(new NextRequest('https://app.kilo.ai/.well-known/ai-catalog.json'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/ai-catalog+json');
    expect(res.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-expose-headers')).toContain('ETag');
    const etag = res.headers.get('etag');
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);

    const body = (await res.json()) as {
      specVersion: string;
      entries: Array<{ identifier: string; type: string; url: string }>;
    };
    expect(body).toEqual({
      specVersion: '1.0',
      entries: [
        {
          identifier: 'urn:air:kilo.ai:mcp:kilo-mcp',
          type: 'application/mcp-server-card+json',
          url: 'https://mcp.kiloapps.io/mcp/server-card',
        },
      ],
    });

    const notModified = GET(
      new NextRequest('https://app.kilo.ai/.well-known/ai-catalog.json', {
        headers: { 'if-none-match': `W/${etag}` },
      })
    );
    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe('');

    const head = HEAD(new NextRequest('https://app.kilo.ai/.well-known/ai-catalog.json'));
    expect(head.status).toBe(200);
    expect(head.headers.get('etag')).toBe(etag);
    expect(await head.text()).toBe('');

    const preflight = OPTIONS();
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toContain('GET');
  });
});
