/**
 * Answers a service's favicon request from its own assets, or null for a path this module does
 * not serve. A favicon is public: no cookie, no store and no origin check, so any caller gets
 * the same bytes, and a request reads no store, mints nothing and answers in constant time.
 * `services/sts` and `services/uts` keep their branded assets; the serving rules are this one.
 */

const FAVICON_SVG_PATH = '/favicon.svg';
const FAVICON_ICO_PATH = '/favicon.ico';

const FAVICON_HEADERS = {
  'Cache-Control': 'public, max-age=86400',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  'X-Content-Type-Options': 'nosniff',
} as const;

export function serveFavicon(
  method: string,
  pathname: string,
  assets: { svg: string; ico: Uint8Array }
): Response | null {
  const ico = pathname === FAVICON_ICO_PATH;
  if (!ico && pathname !== FAVICON_SVG_PATH) return null;
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response(null, {
      status: 405,
      headers: { ...FAVICON_HEADERS, Allow: 'GET, HEAD' },
    });
  }
  return new Response(method === 'HEAD' ? null : ico ? new Uint8Array(assets.ico) : assets.svg, {
    headers: {
      ...FAVICON_HEADERS,
      'Content-Type': ico ? 'image/x-icon' : 'image/svg+xml; charset=utf-8',
    },
  });
}
