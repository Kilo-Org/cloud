import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  assertOAuthOrganizationSso,
  buildInteractiveOrganizationSsoContext,
  OrganizationSsoRequiredError,
} from '@/lib/integrations/oauth/common';
import { getPlatformOAuthConnectPath } from '@/lib/integrations/oauth/paths';

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function GET(request: NextRequest, context: RouteContext) {
  const { id } = await context.params;
  const auth = await getUserFromAuth({ adminOnly: false });
  if (auth.authFailedResponse || !auth.user) {
    const signInUrl = new URL('/users/sign_in', APP_URL);
    signInUrl.searchParams.set('callbackPath', request.nextUrl.pathname);
    return NextResponse.redirect(signInUrl);
  }
  const { user } = auth;

  try {
    await ensureMemberOrganizationAccess(user, id, ORGANIZATION_MANAGE_ROLES);
    await assertOAuthOrganizationSso(buildInteractiveOrganizationSsoContext(auth), id);
    await requireActiveSubscriptionOrTrial(id);
  } catch (error) {
    if (error instanceof OrganizationSsoRequiredError) {
      return NextResponse.redirect(
        new URL(`/organizations/${id}/integrations/linear?error=sso_required`, APP_URL)
      );
    }
    return NextResponse.redirect(new URL('/integrations?error=unauthorized', APP_URL));
  }

  return NextResponse.redirect(
    new URL(getPlatformOAuthConnectPath(PLATFORM.LINEAR, { organizationId: id }), APP_URL)
  );
}
