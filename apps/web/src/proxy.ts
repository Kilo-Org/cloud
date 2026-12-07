import type { NextRequestWithAuth } from 'next-auth/middleware';
import { NextResponse } from 'next/server';
import { withAdminEdgePathGuard } from './middleware/withAdminEdgePathGuard';
import { withAuthenticatedAdminApiRoutes } from './middleware/withAuthenticatedAdminApiRoutes';
import { withKiloEditorCookie } from './middleware/withKiloEditorCookie';
import {
  buildContentSecurityPolicy,
  getConfiguredConnectSrcOrigins,
  getContentSecurityPolicyHeaderName,
  getContentSecurityPolicyMode,
} from '@/lib/security-headers';

function baseProxy(request: NextRequestWithAuth) {
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-pathname', request.nextUrl.pathname);
  requestHeaders.set('x-http-method', request.method);
  // The query, kept separate from the pathname: `appendCallbackPath` re-attaches
  // it to the sign-in callback so a resume link does not lose its `?at=` anchor
  // (and the browser does not lose any other query) across the sign-in detour.
  requestHeaders.set('x-search', request.nextUrl.search);

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  if (request.nextUrl.pathname === '/auth/verify-magic-link') {
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('X-Robots-Tag', 'noindex, noarchive, nofollow');
  }

  const cspHeaderName = getContentSecurityPolicyHeaderName(getContentSecurityPolicyMode());
  if (cspHeaderName) {
    response.headers.set(
      cspHeaderName,
      buildContentSecurityPolicy({
        isDevelopment: process.env.NODE_ENV === 'development',
        connectSrcUrls: getConfiguredConnectSrcOrigins(),
      })
    );
  }

  return response;
}

export const proxy = withAdminEdgePathGuard(
  withAuthenticatedAdminApiRoutes(withKiloEditorCookie(baseProxy))
);

export const config = {
  /*
   * Every API path runs the proxy, whatever its suffix, so an admin tRPC batch
   * cannot reach a handler by adding an image extension. Other paths skip the
   * static asset locations.
   *
   * The array and both entries stay literal: Next's static config extractor
   * evaluates `config` from the source without executing it, and rejects a
   * spread or an imported identifier here. `proxy-matcher.test.ts` pins this
   * array to the runtime `proxyMatcherMatches` definition.
   */
  matcher: [
    '/api/:path*',
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
