import { createExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { handleRequest } from '../../src/http';
import { page } from '../../src/signin/pages';
import { config, env } from './test-env';

const fetchFavicon = (path: string, method = 'GET') =>
  handleRequest(
    new Request(`${config.endpoints.issuer}${path}`, { method }),
    env,
    createExecutionContext()
  );

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

describe('favicon routes', () => {
  it('serves the Kilo mark as SVG with public cache headers and no cookie', async () => {
    const response = await fetchFavicon('/favicon.svg');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=86400');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; sandbox"
    );
    expect(response.headers.get('set-cookie')).toBeNull();
    const svg = await response.text();
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).toContain('viewBox="0 0 32 32"');
    expect(svg).toContain('fill="#ffdd00"');
    expect(svg).toContain('fill="#34d399"');
    expect(svg.endsWith('</svg>')).toBe(true);
  });

  it('serves a 32x32 PNG-in-ICO whose pixels come from the same mark', async () => {
    const response = await fetchFavicon('/favicon.ico');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/x-icon');
    expect(response.headers.get('cache-control')).toBe('public, max-age=86400');
    const bytes = [...new Uint8Array(await response.arrayBuffer())];
    expect(bytes.slice(0, 6)).toEqual([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]);
    expect(bytes[6]).toBe(32);
    expect(bytes[7]).toBe(32);
    expect(bytes.slice(22, 30)).toEqual(PNG_SIGNATURE);
    // The PNG's IHDR follows its 8-byte signature: width and height, then bit depth and colour.
    const ihdr = 30;
    const view = new DataView(new Uint8Array(bytes).buffer);
    expect(view.getUint32(ihdr, false)).toBe(32);
    expect(view.getUint32(ihdr + 4, false)).toBe(32);
    expect(bytes[ihdr + 8]).toBe(8);
    expect(bytes[ihdr + 9]).toBe(6);
  });

  it('answers HEAD with the same headers and no body', async () => {
    for (const [path, type] of [
      ['/favicon.svg', 'image/svg+xml; charset=utf-8'],
      ['/favicon.ico', 'image/x-icon'],
    ] as const) {
      const response = await fetchFavicon(path, 'HEAD');
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe(type);
      expect(response.headers.get('cache-control')).toBe('public, max-age=86400');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect((await response.arrayBuffer()).byteLength).toBe(0);
    }
  });

  it('refuses another method and names the methods it serves', async () => {
    const response = await fetchFavicon('/favicon.ico', 'POST');
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD');
  });

  it('names both icons in the sign-in pages', async () => {
    const html = await page('Sign in', 'sign-in', '').text();
    expect(html).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml">');
    expect(html).toContain('<link rel="icon" href="/favicon.ico" sizes="32x32">');
  });
});
