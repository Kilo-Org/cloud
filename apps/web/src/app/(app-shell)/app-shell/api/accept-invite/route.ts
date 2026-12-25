import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import * as z from 'zod';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import {
  acceptOrganizationInvite,
  getOrganizationById,
  ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED,
  type InvitationAuthenticationContext,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { assertMinimumAppVersion } from '@kilocode/web-shared/lib/trpc/init';
import { ensureHasValidStytch } from '@/lib/user';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { isForgeableCookieSubmission } from '@/lib/auth/same-origin';

const MAX_ACCEPT_INVITE_BODY_BYTES = 4 * 1024;

const requestSchema = z.object({
  token: z.string().trim().min(1).max(512),
});

type InvitationAuthEvidence = {
  userBearerFamily?: 'uts';
  utsInteractiveSso?: { amr: readonly string[] | undefined; ssoOrganizationId?: string };
  ssoSourceOrganizationId?: string;
};

type InvitationInvalidReason =
  | 'not_found'
  | 'expired'
  | 'already_accepted'
  | 'different_email'
  | 'no_longer_valid'
  | 'invalid';

function jsonNoStore(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

/**
 * The invitation acceptance provenance comes from the same credential read that
 * authenticated the request. An interactive UTS bearer is only accepted as an
 * SSO sign-in when its `amr` names `sso` and the WorkOS organization it signed
 * through is still the live authority for the account's email domain; every
 * other case carries no provenance so an SSO-required invitation fails closed.
 */
async function invitationAuthentication(
  auth: InvitationAuthEvidence,
  email: string
): Promise<InvitationAuthenticationContext> {
  if (auth.userBearerFamily === 'uts') {
    const interactive = auth.utsInteractiveSso;
    if (interactive?.amr?.includes('sso') !== true || interactive.ssoOrganizationId === undefined) {
      return {};
    }
    const domain = getLowerDomainFromEmail(email);
    if (domain === null) {
      return {};
    }
    const authority = await resolveSsoAuthorityForDomain(domain);
    if (
      authority.status !== 'required' ||
      authority.workosOrganizationId === null ||
      authority.workosOrganizationId !== interactive.ssoOrganizationId
    ) {
      return {};
    }
    return { provider: 'workos', ssoSourceOrganizationId: authority.sourceOrganizationId };
  }
  if (auth.ssoSourceOrganizationId === undefined) {
    return {};
  }
  return { provider: 'workos', ssoSourceOrganizationId: auth.ssoSourceOrganizationId };
}

function invitationFailureResponse(error: string): NextResponse {
  if (error === ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED) {
    return jsonNoStore({ status: 'sso_required', error: 'sso_required', message: error }, 403);
  }
  let reason: InvitationInvalidReason = 'invalid';
  let status = 400;
  if (error === 'Invitation not found') {
    reason = 'not_found';
    status = 404;
  } else if (error === 'Invitation has expired') {
    reason = 'expired';
    status = 410;
  } else if (error === 'Invitation has already been accepted') {
    reason = 'already_accepted';
    status = 409;
  } else if (error === 'Invitation is for a different email address') {
    reason = 'different_email';
    status = 403;
  } else if (error === 'Invitation is no longer valid') {
    reason = 'no_longer_valid';
    status = 410;
  }
  return jsonNoStore({ status: 'invalid', reason, error }, status);
}

/**
 * POST /app-shell/api/accept-invite
 *
 * Accepts an organization invitation for the authenticated account. The mobile
 * app calls it with a UTS bearer scoped to `organizations.members.write` and a
 * live session; a browser session cookie is admitted only from the app origin.
 * Every response is `no-store`.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    if (isForgeableCookieSubmission(request)) {
      return jsonNoStore({ error: 'Cross-origin request refused' }, 403);
    }
    await assertMinimumAppVersion(request.headers);
    const auth = await getUserFromAuth({
      adminOnly: false,
      requestHeaders: request.headers,
      uts: {
        scope: KILO_API_UTS_SCOPES.organizationsMembersWrite,
        requiresSession: true,
      },
    });
    if (auth.authFailedResponse) {
      auth.authFailedResponse.headers.set('Cache-Control', 'no-store');
      return auth.authFailedResponse;
    }
    if (
      auth.signedOrganizationId !== undefined ||
      auth.organizationId !== undefined ||
      auth.scopedUtsBrowserSession === true
    ) {
      return jsonNoStore(
        { error: 'Organization-scoped credentials cannot accept an invitation' },
        403
      );
    }
    let body: unknown;
    try {
      body = await readBoundedJson(request, MAX_ACCEPT_INVITE_BODY_BYTES);
    } catch (error) {
      if (error instanceof BoundedJsonTooLargeError) {
        return jsonNoStore({ error: 'Request body too large' }, 413);
      }
      throw error;
    }
    if (body === undefined) {
      return jsonNoStore({ error: 'Invalid JSON body' }, 400);
    }
    const input = requestSchema.safeParse(body);
    if (!input.success) {
      return jsonNoStore({ error: 'Invalid request body' }, 400);
    }
    const authentication = await invitationAuthentication(auth, auth.user.google_user_email);
    const result = await acceptOrganizationInvite(auth.user.id, input.data.token, authentication);
    if (!result.success) {
      return invitationFailureResponse(result.error);
    }
    await ensureHasValidStytch(auth.user.id);
    const organization = await getOrganizationById(result.organizationId);
    return jsonNoStore({
      organizationId: result.organizationId,
      organizationName: organization?.name ?? '',
    });
  } catch (error) {
    if (error instanceof TRPCError) {
      return jsonNoStore(
        { error: error.message, message: error.message },
        getHTTPStatusCodeFromError(error)
      );
    }
    console.error('Failed to accept organization invitation', error);
    return jsonNoStore({ error: 'Internal Server Error' }, 500);
  }
}
