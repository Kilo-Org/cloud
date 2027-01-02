import { buildNormalSignInHref } from '@/lib/auth/sign-in-navigation';

/** The invitation location a visitor returns to after signing in. */
export function buildAcceptInviteCallbackPath(token: string): string {
  return `/users/accept-invite/${encodeURIComponent(token)}`;
}

/** The sign-in URL for a signed-out visitor opening an invitation. */
export function buildAcceptInviteSignInUrl(callbackPath: string): string {
  return buildNormalSignInHref({ callbackPath });
}
