import { describe, expect, it } from 'vitest';
import { serveFavicon } from './serve-favicon';

const ASSETS = { svg: '<svg/>', ico: new Uint8Array([0, 1, 2]) };

describe('serveFavicon', () => {
  it('serves the SVG to GET and nothing to HEAD', async () => {
    const get = serveFavicon('GET', '/favicon.svg', ASSETS);
    expect(get?.status).toBe(200);
    expect(get?.headers.get('Content-Type')).toBe('image/svg+xml; charset=utf-8');
    expect(get?.headers.get('Cache-Control')).toBe('public, max-age=86400');
    expect(await get?.text()).toBe('<svg/>');

    const head = serveFavicon('HEAD', '/favicon.svg', ASSETS);
    expect(head?.status).toBe(200);
    expect(await head?.text()).toBe('');
  });

  it('serves the ICO bytes', async () => {
    const ico = serveFavicon('GET', '/favicon.ico', ASSETS);
    expect(ico?.headers.get('Content-Type')).toBe('image/x-icon');
    expect(new Uint8Array((await ico?.arrayBuffer()) ?? [])).toEqual(new Uint8Array([0, 1, 2]));
  });

  it('refuses other methods on a favicon path and ignores other paths', () => {
    const refused = serveFavicon('POST', '/favicon.svg', ASSETS);
    expect(refused?.status).toBe(405);
    expect(refused?.headers.get('Allow')).toBe('GET, HEAD');
    expect(serveFavicon('GET', '/other', ASSETS)).toBeNull();
    expect(serveFavicon('POST', '/other', ASSETS)).toBeNull();
  });
});
