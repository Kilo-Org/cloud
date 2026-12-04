import type { NextRequestWithAuth } from 'next-auth/middleware';
import { NextResponse } from 'next/server';
import { withAuthenticatedAdminApiRoutes } from './middleware/withAuthenticatedAdminApiRoutes';
import { withKiloEditorCookie } from './middleware/withKiloEditorCookie';
import {
  buildContentSecurityPolicy,
  getConfiguredConnectSrcOrigins,
  getContentSecurityPolicyHeaderName,
  getContentSecurityPolicyMode,
} from '@/lib/security-headers';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { guidedMigrationEnvironment, MOVE_ACCOUNT_PATH } from '@/lib/auth/guided-migration-config';
import {
  mintSignInBucket,
  readSignInBucket,
  SIGNIN_BUCKET_COOKIE,
  SIGNIN_BUCKET_HEADER,
  SIGNIN_BUCKET_MAX_AGE_SECONDS,
} from '@kilocode/web-shared/lib/uts-bff/browser-signin-bucket';

const SIGN_IN_PATHS: Record<string, true> = {
  '/users/sign_in': true,
  '/app-shell/sign-in': true,
};

function baseProxy(request: NextRequestWithAuth) {
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-pathname', request.nextUrl.pathname);
  requestHeaders.set('x-http-method', request.method);
  // The query, kept separate from the pathname: `appendCallbackPath` re-attaches
  // it to the sign-in callback so a resume link does not lose its `?at=` anchor
  // (and the browser does not lose any other query) across the sign-in detour.
  requestHeaders.set('x-search', request.nextUrl.search);

  // The per-browser sign-in ramp bucket (design §3): minted once, on the sign-in pages, before the
  // user is known. The request header lets the first visit already render the right page.
  const mintedBucket =
    SIGN_IN_PATHS[request.nextUrl.pathname] === true &&
    readSignInBucket(request.headers.get('cookie')) === null
      ? mintSignInBucket()
      : null;
  if (mintedBucket !== null) requestHeaders.set(SIGNIN_BUCKET_HEADER, mintedBucket);

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  if (mintedBucket !== null) {
    const scheme = (request.headers.get('x-forwarded-proto') ?? request.nextUrl.protocol).replace(
      /:$/,
      ''
    );
    response.cookies.set({
      name: SIGNIN_BUCKET_COOKIE,
      value: mintedBucket,
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      maxAge: SIGNIN_BUCKET_MAX_AGE_SECONDS,
      secure: scheme === 'https',
    });
  }

  if (request.nextUrl.pathname === '/auth/verify-magic-link') {
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('X-Robots-Tag', 'noindex, noarchive, nofollow');
  }

  const cspHeaderName = getContentSecurityPolicyHeaderName(getContentSecurityPolicyMode());
  const guided =
    request.nextUrl.pathname === MOVE_ACCOUNT_PATH ||
    (request.method === 'POST' && request.nextUrl.pathname === '/api/auth/guided-migration')
      ? guidedMigrationEnvironment()
      : null;
  if (cspHeaderName) {
    response.headers.set(
      cspHeaderName,
      buildContentSecurityPolicy({
        isDevelopment: process.env.NODE_ENV === 'development',
        connectSrcUrls: getConfiguredConnectSrcOrigins(),
        guidedFormOrigin: guided === null ? undefined : UTS_ENDPOINTS[guided].issuer,
      })
    );
  }

  return response;
}

export const proxy = withAuthenticatedAdminApiRoutes(withKiloEditorCookie(baseProxy));

export const config = {
  /*
   * Match all request paths except for the ones starting with:
   * - api routes that don't need middleware
   * - _next/static (static files)
   * - _next/image (image optimization files)
   * - favicon.ico (favicon file)
   * - public folder
   */
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)'],
};
