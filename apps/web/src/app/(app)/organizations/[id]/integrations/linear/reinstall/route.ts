import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  assertOAuthOrganizationSso,
  organizationAccessDenialErrorCode,
  signedOrganizationScopeMismatchResponse,
} from '@/lib/integrations/oauth/common';
import { getPlatformOAuthConnectPath } from '@/lib/integrations/oauth/paths';

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function GET(request: NextRequest, context: RouteContext) {
  const { id } = await context.params;
  const auth = await getUserFromAuth({ adminOnly: false });
  if (auth.authFailedResponse || !auth.user) {
    const signInUrl = new URL('/users/sign_in', request.url);
    signInUrl.searchParams.set('callbackPath', request.nextUrl.pathname);
    return NextResponse.redirect(signInUrl);
  }
  const { user } = auth;
  const scopeMismatch = signedOrganizationScopeMismatchResponse(auth, id);
  if (scopeMismatch) return scopeMismatch;

  try {
    await ensureMemberOrganizationAccess(user, id, ORGANIZATION_BILLING_ROLES);
    await assertOAuthOrganizationSso(auth, id);
    await requireActiveSubscriptionOrTrial(id);
  } catch (error) {
    if (organizationAccessDenialErrorCode(error) === 'sso_required') {
      return NextResponse.redirect(new URL('/integrations?error=sso_required', request.url));
    }
    return NextResponse.redirect(new URL('/integrations?error=unauthorized', request.url));
  }

  return NextResponse.redirect(
    new URL(getPlatformOAuthConnectPath(PLATFORM.LINEAR, { organizationId: id }), request.url)
  );
}
