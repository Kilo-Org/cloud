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

/**
 * The self-contained UTS HTML documents (`browserSessionResponse`/`renderUtsHtmlPage` in
 * `@kilocode/web-shared/lib/uts-bff/browser-session`): each route owns its exact strict CSP on
 * the wire, so the proxy's generic CSP must not be layered over it (not even in enforce mode).
 */
const UTS_SELF_CONTAINED_HTML_PATHS: Record<string, true> = {
  '/api/auth/uts/start': true,
  '/api/auth/uts/callback': true,
  '/api/auth/uts/sso/initiate': true,
  '/pages-auth': true,
};

/** A POST browser navigation (`form_post` callbacks such as Apple), not a fetch/XHR POST. */
function isBrowserDocumentPost(request: NextRequestWithAuth): boolean {
  if (request.method !== 'POST') return false;
  const mode = request.headers.get('sec-fetch-mode')?.trim().toLowerCase();
  const dest = request.headers.get('sec-fetch-dest')?.trim().toLowerCase();
  if (mode === 'navigate' || dest === 'document') return true;
  const accept = request.headers.get('accept')?.toLowerCase() ?? '';
  return accept.includes('text/html') && !accept.includes('application/json');
}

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

  let decodedPath = request.nextUrl.pathname;
  try {
    decodedPath = decodeURIComponent(decodedPath);
  } catch {
    // Keep the raw pathname when percent-encoding is malformed.
  }
  const normalizedPath = decodedPath.replace(/\/+$/, '') || '/';
  const isUtsSelfContained = Boolean(UTS_SELF_CONTAINED_HTML_PATHS[normalizedPath]);
  const isCallbackPath = /^\/api\/auth\/callback(?:\/|$)/.test(normalizedPath);
  if (!isUtsSelfContained && !isCallbackPath) {
    const isDenyFrame = normalizedPath === '/app-shell/handoff/continue';
    const isNoReferrer =
      normalizedPath === '/auth/verify-magic-link' || /^\/s(?:\/|$)/.test(normalizedPath);
    response.headers.set('X-Frame-Options', isDenyFrame ? 'DENY' : 'SAMEORIGIN');
    response.headers.set(
      'Referrer-Policy',
      isNoReferrer ? 'no-referrer' : 'strict-origin-when-cross-origin'
    );
  }
  const skipGenericCsp =
    isUtsSelfContained ||
    (isCallbackPath && (request.method === 'GET' || isBrowserDocumentPost(request)));
  const cspHeaderName = skipGenericCsp
    ? null
    : getContentSecurityPolicyHeaderName(getContentSecurityPolicyMode());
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
   * Every API and admin path runs the proxy, whatever its suffix, so an admin
   * tRPC batch or an admin page named with an image extension cannot reach a
   * handler without the request stamps, the admin edge guard and the security
   * headers. Other paths skip the static asset locations.
   *
   * The array and its entries stay literal: Next's static config extractor
   * evaluates `config` from the source without executing it, and rejects a
   * spread or an imported identifier here. `proxy-matcher.test.ts` pins this
   * array to the runtime `proxyMatcherMatches` definition.
   */
  matcher: [
    '/api/:path*',
    '/admin/:path*',
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
