import type { NextFetchEvent, NextRequest } from 'next/server';
import type { MiddlewareFactory } from '@/middleware/types';
import { adminNetworkDecision } from '@kilocode/web-shared/lib/admin/admin-network';
import {
  type AdminEdgePathReachability,
  classifyAdminEdgePath,
  isAdminEdgePrefix,
} from '@kilocode/web-shared/lib/admin/admin-network-policy';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

const adminEdgePathClassifications = new WeakMap<
  NextRequest,
  { pathname: string; reachability: AdminEdgePathReachability }
>();

/**
 * The classification `withAdminEdgePathGuard` already computed for a request,
 * or undefined when it is absent or the pathname changed since then. The base
 * proxy uses it so a proxied request classifies its pathname at most once.
 */
export function getAdminEdgePathClassification(
  request: NextRequest
): AdminEdgePathReachability | undefined {
  const cached = adminEdgePathClassifications.get(request);
  if (!cached || cached.pathname !== request.nextUrl.pathname) return undefined;
  return cached.reachability;
}

/**
 * The Vercel Firewall rule matches an admin path as sent, so a spelling that
 * only becomes admin after decoding (`/%61dmin/api/users`) misses the network
 * allowlist and reaches the route. This gate refuses those spellings, refuses
 * a malformed percent sequence on an admin path, and enforces the admin
 * network allowlist itself for a plain admin path.
 *
 * The last part matters because Next normalizes the path before building
 * `nextUrl` (`/foo/../admin` arrives as `/admin`, and an RSC request loses its
 * suffix), so the proxy cannot tell a normalized alias from a direct request.
 * Enforcing the policy here covers both. Local development, tests and scripts
 * stay `skipped`.
 */
export const withAdminEdgePathGuard: MiddlewareFactory = nextMiddleware => {
  return async (request: NextRequest, nextFetchEvent: NextFetchEvent) => {
    const pathname = request.nextUrl.pathname;
    const reachability = classifyAdminEdgePath(pathname);
    adminEdgePathClassifications.set(request, { pathname, reachability });
    try {
      if (reachability.kind === 'malformed') {
        // A non-admin path with a malformed escape is the app router's to answer;
        // only an admin location is refused here.
        if (!isAdminEdgePrefix(pathname)) return await nextMiddleware(request, nextFetchEvent);
        return new Response('Malformed request path', { status: 400 });
      }
      if (reachability.kind === 'encoded-admin') {
        warnExceptInTest(
          JSON.stringify({ event: 'admin_network_encoded_path_denied', path: pathname })
        );
        return new Response('Forbidden', { status: 403 });
      }
      if (reachability.kind === 'plain-admin') {
        const decision = adminNetworkDecision(request.headers);
        if (decision.kind === 'denied') {
          warnExceptInTest(
            JSON.stringify({
              event: 'admin_network_denied',
              reason: decision.reason,
              path: pathname,
              ip: decision.clientAddress,
            })
          );
          return new Response('Forbidden', { status: 403 });
        }
      }
      return await nextMiddleware(request, nextFetchEvent);
    } finally {
      adminEdgePathClassifications.delete(request);
    }
  };
};
