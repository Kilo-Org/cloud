import 'server-only';
import { cache } from 'react';
import { headers } from 'next/headers';
import { NextResponse } from 'next/server';
import type { User } from '@kilocode/db/schema';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import {
  getUserFromAuth,
  userOrRedirect,
  type GetAuthResponse,
} from '@kilocode/web-shared/lib/user/server';
import { createTRPCContext, type TRPCContext } from '@kilocode/web-shared/lib/trpc/init';

/**
 * Failed auth answers own a response body that can only be consumed once. Every
 * consumer gets its own response so callers inspecting it cannot exhaust
 * another caller's stream in the same render.
 */
function cloneFailedAuthResponse(auth: GetAuthResponse): GetAuthResponse {
  if (auth.user !== null || auth.authFailedResponse == null) return auth;
  const response = auth.authFailedResponse;
  return {
    ...auth,
    authFailedResponse: new NextResponse(response.clone().body, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    }),
  };
}

/**
 * Request-scoped browser auth shared by cloud server components in one render.
 * React.cache scopes it to a single server render, so every new request runs a
 * fresh session verification while serial and concurrent callers in the same
 * render share one read. Blocked accounts are returned here so the caller can
 * redirect them; strict consumers must reject them.
 */
export const getPermissiveServerRenderAuth = cache(async (): Promise<GetAuthResponse> => {
  const requestHeaders = await headers();
  return getUserFromAuth({
    adminOnly: false,
    DANGEROUS_allowBlockedUsers: true,
    requestHeaders,
  });
});

/**
 * Strict server-render auth for components that must never admit a blocked
 * account. Unblocked and signed-out requests reuse the request-scoped read; a
 * blocked account falls back to the exact strict refusal and its response.
 */
export async function getServerRenderAuth(): Promise<GetAuthResponse> {
  const auth = await getPermissiveServerRenderAuth();
  if (auth.user === null) return cloneFailedAuthResponse(auth);
  if (!isBlockedAccount(auth.user)) return auth;
  const requestHeaders = await headers();
  return getUserFromAuth({ adminOnly: false, requestHeaders });
}

/** Server-render equivalent of getUserFromAuthOrRedirect, sharing one read per render. */
export async function getServerRenderUserOrRedirect(
  loggedOutRedirectUrl = '/users/sign_in'
): Promise<User> {
  const requestHeaders = await headers();
  const auth = await getPermissiveServerRenderAuth();
  return userOrRedirect(cloneFailedAuthResponse(auth), loggedOutRedirectUrl, { requestHeaders });
}

/** tRPC context for server-render prefetches, reusing the render's auth read. */
export async function getServerRenderTRPCContext(): Promise<TRPCContext> {
  const headersList = await headers();
  const resolvedAuth = await getServerRenderAuth();
  return createTRPCContext({ headersList, resolvedAuth });
}
