import {
  type NextFetchEvent,
  type NextMiddleware,
  type NextRequest,
  NextResponse,
} from 'next/server';
import type { MiddlewareFactory } from '@/middleware/types';
import { KILO_WEB_RESET_BROWSER_PATH, KILO_WEB_START_PATH } from '@kilocode/uts-contracts';
import {
  getEditorSourceCookieOptions,
  serializeEditorSourceCookie,
} from '@/lib/editorSource.client';

/**
 * Normalizes a request pathname the way the proxy and editor-cookie middleware match boundary
 * routes: percent-decode when well-formed, then strip trailing slashes (defaulting to `/`).
 */
export function normalizeRequestPathname(pathname: string): string {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep the raw pathname when percent-encoding is malformed.
  }
  return decoded.replace(/\/+$/, '') || '/';
}

const UTS_AUTH_BOUNDARY_PATHS: ReadonlySet<string> = new Set([
  KILO_WEB_START_PATH,
  KILO_WEB_RESET_BROWSER_PATH,
]);

export const withKiloEditorCookie: MiddlewareFactory = (nextMiddleware: NextMiddleware) => {
  return async (request: NextRequest, nextFetchEvent: NextFetchEvent) => {
    const result = await nextMiddleware(request, nextFetchEvent);
    const source = request.nextUrl.searchParams.get('source');
    // The UTS start route answers HEAD/prefetch/Continue/refused starts with zero writes; an
    // editor `source` query must not make it set a cookie on those state-free responses. Next's
    // `skipTrailingSlashRedirect` lets trailing-slash and percent-encoded forms reach the same
    // handler, so match the normalized pathname.
    const pathname = normalizeRequestPathname(request.nextUrl.pathname);
    const isUtsAuthBoundary = UTS_AUTH_BOUNDARY_PATHS.has(pathname);
    if (source && result && !isUtsAuthBoundary) {
      // Wrap in NextResponse if needed so we can write the canonical cookie header
      const response =
        result instanceof NextResponse ? result : NextResponse.next({ headers: result.headers });
      response.headers.append(
        'set-cookie',
        serializeEditorSourceCookie(source, getEditorSourceCookieOptions())
      );
      return response;
    }
    return result;
  };
};
