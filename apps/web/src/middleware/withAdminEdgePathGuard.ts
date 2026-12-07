import type { NextFetchEvent } from 'next/server';
import type { NextRequestWithAuth } from 'next-auth/middleware';
import type { MiddlewareFactory } from '@/middleware/types';
import { classifyAdminEdgePath } from '@kilocode/web-shared/lib/admin/admin-network-policy';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

/**
 * The Vercel Firewall rule matches an admin path as sent, so a spelling that
 * only becomes admin after decoding (`/%61dmin/api/users`) misses the network
 * allowlist and reaches the route. This gate refuses those paths before
 * routing, and refuses a path that carries an invalid percent sequence.
 *
 * A path that already matches as sent stays the firewall rule's job: the app
 * guard behind it still checks the network. So this gate never decides the
 * allowlist itself; it only closes the spellings the rule cannot see.
 */
export const withAdminEdgePathGuard: MiddlewareFactory = nextMiddleware => {
  return async (request: NextRequestWithAuth, nextFetchEvent: NextFetchEvent) => {
    const pathname = request.nextUrl.pathname;
    const reachability = classifyAdminEdgePath(pathname);
    if (reachability.kind === 'malformed') {
      return new Response('Malformed request path', { status: 400 });
    }
    if (reachability.kind === 'encoded-admin') {
      warnExceptInTest(
        JSON.stringify({ event: 'admin_network_encoded_path_denied', path: pathname })
      );
      return new Response('Forbidden', { status: 403 });
    }
    return nextMiddleware(request, nextFetchEvent);
  };
};
