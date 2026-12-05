/**
 * The Kilo mark as this service's favicon. The glyphs are the exact paths of
 * apps/web/public/favicon/favicon.svg on the same 32x32 pixel grid; the O of the mark is this
 * service's badge: a dark tile with a 3px cyan ring, flush with the frame's corner, that holds a
 * cyan pixel bolt. The bolt says "machine crypto mint" beside the web app's plain mark.
 *
 * Both responses come from this module: a string and a static byte array, so a favicon request
 * reads no store, mints nothing and answers in constant time.
 */

const FAVICON_SVG_PATH = '/favicon.svg';
const FAVICON_ICO_PATH = '/favicon.ico';

export const STS_FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32"><rect width="32" height="32" fill="#0c1222"/><path fill="#38bdf8" d="M0,0v32h32V0H0ZM29,29H3V3h26v26Z"/><g fill="#ffdd00"><path d="M23,26v-2h3v-5l-2-2h-4v2h-3v5l2,2h4ZM20,20h3v3h-3v-3Z"/><rect x="12" y="17" width="3" height="3"/><polygon points="26,12 23,12 23,9 20,6 17,6 17,9 20,9 20,12 17,12 17,15 26,15 26,12"/><polygon points="15,26 15,23 9,23 9,17 6,17 6,23.1875 8.8125,26 15,26"/><rect x="12" y="6" width="3" height="3"/><polygon points="9,12 12,12 12,15 15,15 15,12 12,9 9,9 9,6 6,6 6,15 9,15 9,12"/></g><rect x="17" y="17" width="15" height="15" fill="#38bdf8"/><rect x="20" y="20" width="9" height="9" fill="#060a14"/><g fill="#38bdf8"><rect x="24" y="19" width="2" height="1"/><rect x="23" y="20" width="2" height="1"/><rect x="23" y="21" width="2" height="1"/><rect x="22" y="22" width="2" height="1"/><rect x="21" y="23" width="5" height="1"/><rect x="23" y="24" width="3" height="1"/><rect x="24" y="25" width="2" height="1"/><rect x="23" y="26" width="2" height="1"/><rect x="22" y="27" width="2" height="1"/><rect x="21" y="28" width="2" height="1"/></g></svg>';

/** A 32x32 PNG-in-ICO rendered from the SVG above at one image pixel per grid pixel. */
export const STS_FAVICON_ICO = decodeBase64(
  'AAABAAEAICAAAAEAIAAAAQAAFgAAAIlQTkcNChoKAAAADUlIRFIAAAAgAAAAIAgGAAAAc3p69AAAAMdJREFUeNpjtNj74z/DAAImhgEGA+4AFmTOlVAtuliqs/raaBRgjwJk8Pn0PTib11QJrzgutQMSAsiOGbAoIMURLKQaiC2IsUXR59P3iIoOJloHMU2igJqOICoKCAUxLgcRkztGCyIWYoKdkDiphc/wK4qRa7fRBglNygFSEtwlXyE4W2/zOwwxZPHhHQW4fE9xbUhMdCAHMSGHMJEb14TSASGfExUFlDiCmOAnKgoocQQx6WDAEyHTQFrOwMDAwDjaOR1oBwAAMcVZAHalWNAAAAAASUVORK5CYII='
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
export function serveStsFavicon(method: string, pathname: string): Response | null {
  const ico = pathname === FAVICON_ICO_PATH;
  if (!ico && pathname !== FAVICON_SVG_PATH) return null;
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response(null, {
      status: 405,
      headers: { ...FAVICON_HEADERS, Allow: 'GET, HEAD' },
    });
  }
  return new Response(method === 'HEAD' ? null : ico ? STS_FAVICON_ICO : STS_FAVICON_SVG, {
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
