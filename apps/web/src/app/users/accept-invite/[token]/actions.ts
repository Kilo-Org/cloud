'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getBrowserSignInOrRedirect } from '@kilocode/web-shared/lib/user/server';
import {
  acceptOrganizationInvite,
  ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED,
  type InvitationAuthenticationContext,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { isLoopbackHostname } from '@kilocode/web-shared/lib/loopback-host';
import { ensureHasValidStytch } from '@/lib/user';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';
import { buildAcceptInviteCallbackPath, buildAcceptInviteSignInUrl } from './paths';

function configuredProtocol(hostname: string): string | null {
  try {
    const configured = new URL(process.env.APP_URL_OVERRIDE || APP_URL);
    if (configured.hostname.toLowerCase() !== hostname.toLowerCase()) return null;
    if (configured.protocol === 'http:') return 'http';
    if (configured.protocol === 'https:') return 'https';
    return null;
  } catch {
    return null;
  }
}

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map(part => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  if (octets.some(octet => !Number.isInteger(octet) || octet > 255)) return false;
  const [first, second] = octets;
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

function isPrivateNetworkHostname(hostname: string): boolean {
  if (isPrivateIpv4(hostname)) return true;
  const ipv6 = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
  if (!ipv6.includes(':')) return false;
  const firstHextet = Number.parseInt(ipv6.split(':')[0] || '0', 16);
  if (!Number.isFinite(firstHextet)) return false;
  return (firstHextet & 0xfe00) === 0xfc00 || (firstHextet & 0xffc0) === 0xfe80;
}

function hostName(host: string): string | null {
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return null;
  }
}

function fallbackProtocol(host: string | null): string {
  if (!host) return 'https';
  const hostname = hostName(host);
  if (hostname === null) return 'https';
  const configured = configuredProtocol(hostname);
  if (configured) return configured;
  if (isLoopbackHostname(hostname)) return 'http';
  if (process.env.NODE_ENV !== 'production' && isPrivateNetworkHostname(hostname)) {
    return 'http';
  }
  return 'https';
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

  const callbackPath = buildAcceptInviteCallbackPath(token);
  const { user, authentication } = await invitationSignIn(buildAcceptInviteSignInUrl(callbackPath));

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
