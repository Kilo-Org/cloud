import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import {
  acceptOrganizationInvite,
  ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED,
  type InvitationAuthenticationContext,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { ensureHasValidStytch } from '@/lib/user';

const AcceptInviteBodySchema = z.strictObject({
  token: z.string().min(1).max(4096),
});

function json(body: unknown, status: number): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

/**
 * Accepts one organization invitation for the signed-in mobile account. The
 * route requires a verified UTS bearer for `organizations.members.write`, so a
 * browser session or legacy bearer never reaches the invitation service.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const auth = await getUserFromAuth({
    adminOnly: false,
    requestHeaders: request.headers,
    uts: { scope: KILO_API_UTS_SCOPES.organizationsMembersWrite },
  });
  if (auth.authFailedResponse) {
    auth.authFailedResponse.headers.set('Cache-Control', 'no-store');
    return auth.authFailedResponse;
  }
  if (auth.userBearerFamily !== 'uts') {
    return json({ status: 'unauthorized' }, 401);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ status: 'invalid' }, 400);
  }
  const parsed = AcceptInviteBodySchema.safeParse(body);
  if (!parsed.success) {
    return json({ status: 'invalid' }, 400);
  }

  const interactiveSso = auth.utsInteractiveSso;
  let authentication: InvitationAuthenticationContext = {};
  if (interactiveSso !== undefined && interactiveSso.amr?.includes('sso') === true) {
    authentication = {
      provider: 'workos',
      ...(interactiveSso.ssoOrganizationId === undefined
        ? {}
        : { ssoSourceOrganizationId: interactiveSso.ssoOrganizationId }),
    };
  }

  const result = await acceptOrganizationInvite(auth.user.id, parsed.data.token, authentication);
  if (!result.success) {
    if (result.error === ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED) {
      return json({ status: 'sso_required' }, 403);
    }
    return json({ status: 'invalid', error: result.error }, 400);
  }

  // An invited account becomes eligible for later steps, so it must carry a
  // current Stytch user record just like the web acceptance flow.
  await ensureHasValidStytch(auth.user.id);

  return json({ status: 'accepted', organizationId: result.organizationId }, 200);
}
