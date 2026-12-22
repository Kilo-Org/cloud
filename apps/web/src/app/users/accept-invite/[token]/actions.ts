'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getBrowserSignInOrRedirect } from '@kilocode/web-shared/lib/user/server';
import {
  acceptOrganizationInvite,
  ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED,
  type InvitationAuthenticationContext,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { ensureHasValidStytch } from '@/lib/user';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';

function fallbackProtocol(host: string | null): string {
  if (!host) return 'https';
  const hostname = host.startsWith('[')
    ? host.slice(0, host.indexOf(']') + 1 || undefined)
    : host.split(':')[0];
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
    ? 'http'
    : 'https';
}

function sameOriginRequest(requestHeaders: Headers): Request | null {
  const host = requestHeaders.get('x-forwarded-host') ?? requestHeaders.get('host');
  if (!host) return null;
  const forwardedProto = requestHeaders.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const proto = forwardedProto || fallbackProtocol(host);

  try {
    return new Request(`${proto}://${host}`, { headers: requestHeaders });
  } catch {
    return null;
  }
}

export type AcceptInviteState = {
  status: 'error';
  requiresSso: boolean;
  userId: string;
};

/**
 * The account accepting the invitation and how its browser session signed in, from one read, so
 * a bearer credential, another cookie of the browser or a later read never speaks for the
 * account; a session that read could not check is the retry page, never an acceptance without
 * provenance.
 */
async function invitationSignIn(
  signInUrl: string
): Promise<{ user: { id: string }; authentication: InvitationAuthenticationContext }> {
  const { user, authProvider, ssoSourceOrganizationId } =
    await getBrowserSignInOrRedirect(signInUrl);
  return { user, authentication: { provider: authProvider, ssoSourceOrganizationId } };
}

export async function acceptInviteAction(
  token: string,
  _previousState: AcceptInviteState | null = null,
  _formData?: FormData
): Promise<AcceptInviteState | null> {
  const requestHeaders = new Headers(await headers());
  const request = sameOriginRequest(requestHeaders);
  if (!request || !isSameOriginSubmission(request)) {
    throw new Error('Invitation acceptance must be a same-origin form submission');
  }

  const callbackPath = `/users/accept-invite/${encodeURIComponent(token)}`;
  const { user, authentication } = await invitationSignIn(
    `/users/sign_in?callbackPath=${encodeURIComponent(callbackPath)}`
  );

  const result = await acceptOrganizationInvite(user.id, token, authentication);

  if (result.success) {
    // we need to set user to be styched if they're not so they don't get styched since they were invited to an org
    await ensureHasValidStytch(user.id);
    // now that the user has signed up (or in) redirect to the standard after sign up page
    // for possible stitch validation etc
    redirect(`/organizations/${result.organizationId}`);
  }

  return {
    status: 'error',
    requiresSso: result.error === ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED,
    userId: user.id,
  };
}
