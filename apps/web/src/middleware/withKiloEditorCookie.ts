import { type NextFetchEvent, NextResponse } from 'next/server';
import type { MiddlewareFactory } from '@/middleware/types';
import { EDITOR_SOURCE_COOKIE_NAME } from '@/lib/editorSource.client';
import type { NextMiddlewareWithAuth, NextRequestWithAuth } from 'next-auth/middleware';

export const withKiloEditorCookie: MiddlewareFactory = (nextMiddleware: NextMiddlewareWithAuth) => {
  return async (request: NextRequestWithAuth, nextFetchEvent: NextFetchEvent) => {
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
      // Wrap in NextResponse if needed so we can use the cookie API
      const response =
        result instanceof NextResponse ? result : NextResponse.next({ headers: result.headers });
      response.cookies.set({
        name: EDITOR_SOURCE_COOKIE_NAME,
        value: source,
        httpOnly: false,
        secure: process.env.NODE_ENV === 'production',
        path: '/',
      });
      return response;
    }
    return result;
  };
};
