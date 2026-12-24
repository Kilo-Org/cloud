import 'server-only';
import { cache } from 'react';
import { redirect } from 'next/navigation';
import {
  getUserFromAuth,
  userOrRedirect,
  type GetAuthResponse,
} from '@kilocode/web-shared/lib/user/server';

/**
 * Request auth shared by server components and the helpers they call. React.cache
 * scopes it to one server render, so concurrent and sequential reads in the same
 * render reuse one lookup while every new request runs a fresh check.
 */
export const getServerComponentAuth = cache(async () => {
  return getUserFromAuth({ adminOnly: false });
});

/**
 * Resolves the request user with the same redirect semantics as
 * `getUserFromAuthOrRedirect`, while keeping the auth response so server
 * helpers can reuse it instead of authenticating again.
 */
export async function getServerComponentUserOrRedirect(
  loggedOutRedirectUrl = '/users/sign_in'
): Promise<{ auth: GetAuthResponse; user: NonNullable<GetAuthResponse['user']> }> {
  const auth = await getServerComponentAuth();
  if (!auth.user && auth.refusalReason === 'account_blocked') {
    redirect('/account-blocked');
  }
  const user = await userOrRedirect(auth, loggedOutRedirectUrl);
  return { auth, user };
}
