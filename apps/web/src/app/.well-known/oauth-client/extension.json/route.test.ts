import { NextRequest } from 'next/server';
import {
  KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL,
  KILO_EXTENSION_REMOTE_MCP_RELEASE_REDIRECT_URIS,
} from '@kilocode/uts-contracts';
import { GET, HEAD, OPTIONS } from './route';

const DOCUMENT_URL = 'https://app.kilo.ai/.well-known/oauth-client/extension.json';

describe('GET|HEAD|OPTIONS /.well-known/oauth-client/extension.json', () => {
  it('serves the extension CIMD document with cache, ETag, and CORS headers', async () => {
    const response = GET(new NextRequest(DOCUMENT_URL));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(response.headers.get('etag')).toMatch(/^"[0-9a-f]{64}"$/);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-methods')).toContain('GET');
    expect(response.headers.get('access-control-allow-methods')).toContain('HEAD');
    expect(response.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(response.headers.get('location')).toBeNull();

    const raw = await response.text();
    expect(new TextEncoder().encode(raw).byteLength).toBeLessThan(8192);
    const document = JSON.parse(raw) as Record<string, unknown>;
    expect(document).toEqual({
      client_id: KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL,
      client_name: 'Kilo Extension',
      client_uri: 'https://kilo.ai',
      grant_types: ['authorization_code', 'refresh_token'],
      redirect_uris: [...KILO_EXTENSION_REMOTE_MCP_RELEASE_REDIRECT_URIS],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
    expect(document.client_id).toBe(DOCUMENT_URL);
  });

  it('revalidates with conditional requests and answers HEAD without a body', async () => {
    const initial = GET(new NextRequest(DOCUMENT_URL));
    const etag = initial.headers.get('etag');
    expect(etag).not.toBeNull();

    const notModified = GET(
      new NextRequest(DOCUMENT_URL, { headers: { 'if-none-match': etag ?? '' } })
    );
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('etag')).toBe(etag);
    expect(await notModified.text()).toBe('');

    const stale = GET(new NextRequest(DOCUMENT_URL, { headers: { 'if-none-match': '"stale"' } }));
    expect(stale.status).toBe(200);

    const head = HEAD(new NextRequest(DOCUMENT_URL));
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('application/json');
    expect(head.headers.get('etag')).toBe(etag);
    expect(await head.text()).toBe('');
  });

  it('answers CORS preflight with 204 and no-store caching', async () => {
    const response = OPTIONS();

    expect(response.status).toBe(204);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-methods')).toBe('GET, HEAD, OPTIONS');
    expect(response.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(await response.text()).toBe('');
  });
});
