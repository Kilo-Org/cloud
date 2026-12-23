import 'server-only';
import { cache } from 'react';
import { headers } from 'next/headers';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import {
  getUserFromAuth,
  userOrRedirect,
  type GetAuthResponse,
} from '@kilocode/web-shared/lib/user/server';
import type { User } from '@kilocode/db/schema';

/**
 * Authentication shared by the Cloud Agent layout, its sidebar/chat prefetches,
 * and its child pages. React.cache scopes the read to one server render, so
 * those callers share one session verification and user lookup while every
 * new request runs a fresh check.
 */
export const getCloudRequestAuth = cache(async (): Promise<GetAuthResponse> => {
  const requestHeaders = await headers();
  return getUserFromAuth({
    adminOnly: false,
    DANGEROUS_allowBlockedUsers: true,
    requestHeaders,
  });
});

function cloneFailedAuth(auth: GetAuthResponse): GetAuthResponse {
  if (auth.user !== null) return auth;
  return {
    ...auth,
    authFailedResponse: auth.authFailedResponse.clone() as typeof auth.authFailedResponse,
  };
}

/**
 * Resolves the Cloud Agent user or redirects to sign-in (preserving the
 * callback path) or to the blocked-account page, using the request-scoped auth
 * read.
 */
export async function getCloudUserOrRedirect(
  loggedOutRedirectUrl = '/users/sign_in'
): Promise<User> {
  const requestHeaders = await headers();
  const auth = cloneFailedAuth(await getCloudRequestAuth());
  return userOrRedirect(auth, loggedOutRedirectUrl, { requestHeaders });
}

/**
 * Request-scoped inputs for `createTRPCContext` and organization authorization.
 * A blocked account is never returned as `resolvedAuth`, so those consumers
 * keep enforcing the block themselves.
 */
export async function getCloudContextAuth(): Promise<{
  requestHeaders: Headers;
  resolvedAuth?: GetAuthResponse;
}> {
  const requestHeaders = await headers();
  const auth = await getCloudRequestAuth();
  const resolvedAuth =
    auth.user === null || !isBlockedAccount(auth.user) ? cloneFailedAuth(auth) : undefined;
  return { requestHeaders, ...(resolvedAuth !== undefined && { resolvedAuth }) };
}
