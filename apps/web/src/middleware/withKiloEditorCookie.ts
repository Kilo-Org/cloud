import {
  type NextFetchEvent,
  type NextMiddleware,
  type NextRequest,
  NextResponse,
} from 'next/server';
import type { MiddlewareFactory } from '@/middleware/types';
import {
  getEditorSourceCookieOptions,
  serializeEditorSourceCookie,
} from '@/lib/editorSource.client';

export const withKiloEditorCookie: MiddlewareFactory = (nextMiddleware: NextMiddleware) => {
  return async (request: NextRequest, nextFetchEvent: NextFetchEvent) => {
    const result = await nextMiddleware(request, nextFetchEvent);
    const source = request.nextUrl.searchParams.get('source');
    // The UTS start route answers HEAD/prefetch/Continue/refused starts with zero writes; an
    // editor `source` query must not make it set a cookie on those state-free responses. Next's
    // `skipTrailingSlashRedirect` lets the trailing-slash form reach the same handler.
    const pathname = request.nextUrl.pathname;
    const isUtsAuthBoundary =
      pathname === '/api/auth/uts/start' ||
      pathname === '/api/auth/uts/start/' ||
      pathname === '/api/auth/uts/reset-browser' ||
      pathname === '/api/auth/uts/reset-browser/';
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
