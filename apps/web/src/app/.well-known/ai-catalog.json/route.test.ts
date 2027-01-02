import {
  AI_CATALOG_MEDIA_TYPE,
  KILO_MCP_AI_CATALOG_ID,
  KILO_MCP_PUBLIC_ORIGIN,
  KILO_MCP_SERVER_CARD_PATH,
  SERVER_CARD_MEDIA_TYPE,
  buildAiCatalog,
} from '@kilocode/uts-contracts';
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

    const expectedCatalog = {
      specVersion: '1.0',
      entries: [
        {
          identifier: 'urn:air:kilo.ai:mcp:kilo-mcp',
          type: 'application/mcp-server-card+json',
          url: 'https://mcp.kiloapps.io/mcp/server-card',
        },
      ],
    };
    const body = (await res.json()) as {
      specVersion: string;
      entries: Array<{ identifier: string; type: string; url: string }>;
    };
    expect(body).toEqual(expectedCatalog);
    expect(AI_CATALOG_MEDIA_TYPE).toBe('application/ai-catalog+json');
    expect(KILO_MCP_AI_CATALOG_ID).toBe('urn:air:kilo.ai:mcp:kilo-mcp');
    expect(SERVER_CARD_MEDIA_TYPE).toBe('application/mcp-server-card+json');
    expect(KILO_MCP_PUBLIC_ORIGIN).toBe('https://mcp.kiloapps.io');
    expect(KILO_MCP_SERVER_CARD_PATH).toBe('/mcp/server-card');
    expect(buildAiCatalog(KILO_MCP_PUBLIC_ORIGIN)).toEqual(expectedCatalog);

    for (const ifNoneMatch of [`W/${etag}`, `"other", ${etag}`, '*']) {
      const notModified = GET(
        new NextRequest('https://app.kilo.ai/.well-known/ai-catalog.json', {
          headers: { 'if-none-match': ifNoneMatch },
        })
      );
      expect(notModified.status).toBe(304);
      expect(notModified.headers.get('etag')).toBe(etag);
      expect(notModified.headers.get('cache-control')).toBe('public, max-age=3600');
      expect(notModified.headers.get('access-control-allow-origin')).toBe('*');
      expect(notModified.headers.get('content-type')).toBeNull();
      expect(await notModified.text()).toBe('');
    }

    const head = HEAD(new NextRequest('https://app.kilo.ai/.well-known/ai-catalog.json'));
    expect(head.status).toBe(200);
    expect(head.headers.get('etag')).toBe(etag);
    expect(await head.text()).toBe('');

    const preflight = OPTIONS();
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toContain('GET');
    expect(preflight.headers.get('cross-origin-resource-policy')).toBeNull();
    expect(preflight.headers.get('cache-control')).toBeNull();
    expect(preflight.headers.get('etag')).toBeNull();
    expect(await preflight.text()).toBe('');
  });
});
