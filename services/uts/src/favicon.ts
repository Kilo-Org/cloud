/**
 * The Kilo mark as this issuer's favicon. The glyphs are the exact paths of
 * apps/web/public/favicon/favicon.svg on the same 32x32 pixel grid; the O of the mark is this
 * service's badge: a dark tile with a 3px Kilo-yellow ring, flush with the frame's corner, that
 * holds an emerald pixel key. The key says "sign-in and identity" beside the web app's plain mark.
 *
 * Both responses come from this module: a string and a static byte array, so a favicon request
 * reads no store, mints nothing and answers in constant time.
 */

const FAVICON_SVG_PATH = '/favicon.svg';
const FAVICON_ICO_PATH = '/favicon.ico';

export const UTS_FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32"><rect width="32" height="32" fill="#111111"/><path fill="#ffdd00" d="M0,0v32h32V0H0ZM29,29H3V3h26v26Z"/><g fill="#ffdd00"><path d="M23,26v-2h3v-5l-2-2h-4v2h-3v5l2,2h4ZM20,20h3v3h-3v-3Z"/><rect x="12" y="17" width="3" height="3"/><polygon points="26,12 23,12 23,9 20,6 17,6 17,9 20,9 20,12 17,12 17,15 26,15 26,12"/><polygon points="15,26 15,23 9,23 9,17 6,17 6,23.1875 8.8125,26 15,26"/><rect x="12" y="6" width="3" height="3"/><polygon points="9,12 12,12 12,15 15,15 15,12 12,9 9,9 9,6 6,6 6,15 9,15 9,12"/></g><rect x="17" y="17" width="15" height="15" fill="#ffdd00"/><rect x="20" y="20" width="9" height="9" fill="#0a0a0a"/><g fill="#34d399"><rect x="21" y="20" width="5" height="1"/><rect x="21" y="21" width="1" height="1"/><rect x="25" y="21" width="1" height="1"/><rect x="21" y="22" width="1" height="1"/><rect x="23" y="22" width="1" height="1"/><rect x="25" y="22" width="1" height="1"/><rect x="21" y="23" width="1" height="1"/><rect x="25" y="23" width="1" height="1"/><rect x="21" y="24" width="5" height="1"/><rect x="22" y="25" width="2" height="1"/><rect x="22" y="26" width="3" height="1"/><rect x="22" y="27" width="2" height="1"/><rect x="22" y="28" width="3" height="1"/></g></svg>';

/** A 32x32 PNG-in-ICO rendered from the SVG above at one image pixel per grid pixel. */
export const UTS_FAVICON_ICO = decodeBase64(
  'AAABAAEAICAAAAEAIAALAQAAFgAAAIlQTkcNChoKAAAADUlIRFIAAAAgAAAAIAgGAAAAc3p69AAAANJJREFUeNpj/H+X4T/DAAImhgEGA+4AFmSOkIkgXSx9d+b9aBRgjwJcwYQcNdjEcakdkBBAdsyARQEpjmAh1UBsQYwtit6deU9UdDDROohpEgXUdARRUUAoiHE5iJjcMVoQMSJXxyOyLqB6UTzaIKFJOUBKo4Vbl4tB62Q/hvg180I4++vlb+Q7gFiAbCE2B9ElCvBZTHZtSEp0IIcCyQ4QMhGkKHsR43uCUUBuyYjs82vmhXhDgoXSVE9MSOBzAM3LAULpgOYOIJQWGEc7pwPtAAApLl7auyPyOAAAAABJRU5ErkJggg=='
);

const FAVICON_HEADERS = {
  'Cache-Control': 'public, max-age=86400',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  'X-Content-Type-Options': 'nosniff',
} as const;

/**
 * Answers a favicon request, or null for a path this module does not serve. A favicon is public:
 * no cookie, no store and no origin check, so any caller gets the same bytes.
 */
export function serveUtsFavicon(method: string, pathname: string): Response | null {
  const ico = pathname === FAVICON_ICO_PATH;
  if (!ico && pathname !== FAVICON_SVG_PATH) return null;
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response(null, {
      status: 405,
      headers: { ...FAVICON_HEADERS, Allow: 'GET, HEAD' },
    });
  }
  return new Response(method === 'HEAD' ? null : ico ? UTS_FAVICON_ICO : UTS_FAVICON_SVG, {
    headers: {
      ...FAVICON_HEADERS,
      'Content-Type': ico ? 'image/x-icon' : 'image/svg+xml; charset=utf-8',
    },
  });
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
