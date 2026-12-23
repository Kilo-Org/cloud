import 'server-only';
import { cache } from 'react';
import { headers } from 'next/headers';
import type { User } from '@kilocode/db/schema';
import {
  getUserFromAuth,
  userOrRedirect,
  type GetAuthResponse,
} from '@kilocode/web-shared/lib/user/server';
import {
  createTRPCContext,
  type CreateTRPCContextOpts,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';

/**
 * Browser auth for server components, scoped to one React render. Layouts,
 * prefetches and pages in the same request share one primary session read
 * instead of each repeating browser-session and issuer checks. Every new
 * request starts a fresh render scope, so no state crosses requests.
 */
export const getServerComponentAuth = cache(async (): Promise<GetAuthResponse> => {
  const requestHeaders = await headers();
  return getUserFromAuth({
    adminOnly: false,
    DANGEROUS_allowBlockedUsers: true,
    requestHeaders,
  });
});

/**
 * Resolves the signed-in user for a server component, preserving the
 * caller's sign-in callback path, retired-session reconnect, unavailable-check
 * and blocked-account redirects. Only the auth read is shared; the redirect is
 * evaluated per caller.
 */
export async function getServerComponentUserOrRedirect(
  loggedOutRedirectUrl = '/users/sign_in'
): Promise<User> {
  const requestHeaders = await headers();
  return userOrRedirect(await getServerComponentAuth(), loggedOutRedirectUrl, { requestHeaders });
}

/**
 * Builds a tRPC context for a server component from the shared browser auth.
 * The shared context ignores the resolved auth for UTS and self-cleanup
 * requests, and never admits a blocked account.
 */
export async function createServerComponentTRPCContext(
  opts?: Omit<CreateTRPCContextOpts, 'resolvedAuth' | 'requestHeaders'>
): Promise<TRPCContext> {
  const requestHeaders = await headers();
  const resolvedAuth = await getServerComponentAuth();
  return createTRPCContext({ ...opts, requestHeaders, resolvedAuth });
}
