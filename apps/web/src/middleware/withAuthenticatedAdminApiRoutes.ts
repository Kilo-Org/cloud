import type { NextFetchEvent, NextRequest } from 'next/server';
import type { MiddlewareFactory } from '@/middleware/types';
import type { NextMiddlewareWithAuth, NextRequestWithAuth } from 'next-auth/middleware';
import { withAuth } from 'next-auth/middleware';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { installWebRuntimeSecrets } from '@/runtime-secrets';
import { hasUtsBrowserCookie } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

/**
 * Each path below belongs to a handler that verifies admin access itself: it
 * either calls `getUserFromAuth({ adminOnly: true })` or reaches an
 * `adminProcedure`, so the middleware lets the request through. A dynamic
 * segment matches one path segment. A new handler must add its exact path here
 * together with that verification, or leave the path out and let the middleware
 * apply its own admin check.
 */
export const ADMIN_API_ROUTES_WITH_OWN_ADMIN_CHECK = [
  '/admin/api/enrichment-data/upsert',
  '/admin/api/users',
  '/admin/api/users/add-credit',
  '/admin/api/users/credit-transactions',
  '/admin/api/users/gdpr-removal',
  '/admin/api/users/heuristic-analysis/grouped',
  '/admin/api/users/heuristic-analysis/raw',
  '/admin/api/users/payment-methods',
  '/admin/api/users/search',
  '/admin/api/users/[id]/dev/insert-usage-record',
  '/admin/api/users/[id]/kill-balance-cache',
  '/admin/api/users/[id]/referrals',
];

// Only a one-segment dynamic name such as `[id]` is a wildcard, and it matches
// exactly one path segment. Any other bracketed segment stays literal, so a
// catch-all handler can never widen an entry: it is not exempted here, and the
// middleware keeps applying its admin check to the requests it serves.
export function toRoutePattern(route: string): string {
  return route
    .split('/')
    .map(segment =>
      /^\[[^[\].]+\]$/.test(segment) ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    )
    .join('/');
}

// One optional trailing slash keeps a listed handler reachable through the
// request path Next.js serves it on.
const ADMIN_API_ROUTE_WITH_OWN_ADMIN_CHECK = new RegExp(
  `^(?:${ADMIN_API_ROUTES_WITH_OWN_ADMIN_CHECK.map(toRoutePattern).join('|')})/?$`
);

export function hasOwnAdminCheck(pathname: string): boolean {
  return ADMIN_API_ROUTE_WITH_OWN_ADMIN_CHECK.test(pathname);
}

/**
 * The `isAdmin` claim this middleware reads is a coarse first layer for the
 * NextAuth browser session. Each admin API handler confirms the current admin,
 * blocked and session state from the database on every request, through
 * `getUserFromAuth({ adminOnly: true })` or an admin tRPC procedure, and
 * `withAuthenticatedAdminApiRoutes.test.ts` fails when a handler stops doing
 * that. Where this deployment serves UTS browser sessions, a staff browser holds a UTS
 * session that carries no NextAuth claim, so the handler's staff admission (the
 * same for either session family) is the only gate.
 */
export const withAuthenticatedAdminApiRoutes: MiddlewareFactory = nextMiddleware => {
  return async (request: NextRequest, nextFetchEvent: NextFetchEvent) => {
    if (
      request.nextUrl.pathname.startsWith('/admin/api/') &&
      !hasOwnAdminCheck(request.nextUrl.pathname) &&
      // A signed-in UTS browser holds the session cookie and carries no NextAuth claim, so its
      // staff admission is the handler's (the same for either session family). The ramp's flag is
      // not read here: edge middleware must not load the PostHog server client, and a browser the
      // ramp serves that has not signed in through UTS yet is still gated by NextAuth.
      !hasUtsBrowserCookie(request.headers.get('cookie'))
    ) {
      installWebRuntimeSecrets();
      const secret = await readServerSecret(
        'NEXTAUTH_SECRET',
        () => process.env.NEXTAUTH_SECRET ?? process.env.AUTH_SECRET ?? ''
      );
      // Narrow adapter for the retiring next-auth v4 `withAuth` wrapper until its Jan 13 removal.
      return withAuth(nextMiddleware as NextMiddlewareWithAuth, {
        secret,
        callbacks: {
          authorized: ({ token }) => !!token?.isAdmin,
        },
      })(request as NextRequestWithAuth, nextFetchEvent);
    } else {
      return await nextMiddleware(request, nextFetchEvent);
    }
  };
};
