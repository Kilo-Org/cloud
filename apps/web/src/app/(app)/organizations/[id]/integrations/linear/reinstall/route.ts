import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';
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

const OrganizationIdSchema = z.uuid();

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function GET(_request: NextRequest, context: RouteContext) {
  const { id } = await context.params;
  const parsedId = OrganizationIdSchema.safeParse(id);
  if (!parsedId.success) {
    return NextResponse.json(
      { error: 'Invalid organization ID' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  const organizationId = parsedId.data;
  const auth = await getUserFromAuth({ adminOnly: false });
  if (auth.authFailedResponse || !auth.user) {
    const signInUrl = new URL('/users/sign_in', APP_URL);
    signInUrl.searchParams.set(
      'callbackPath',
      `/organizations/${organizationId}/integrations/linear/reinstall`
    );
    return NextResponse.redirect(signInUrl);
  }
  const { user } = auth;

  try {
    await ensureMemberOrganizationAccess(user, organizationId, ORGANIZATION_MANAGE_ROLES);
    await assertOAuthOrganizationSso(buildInteractiveOrganizationSsoContext(auth), organizationId);
    await requireActiveSubscriptionOrTrial(organizationId);
  } catch (error) {
    if (error instanceof OrganizationSsoRequiredError) {
      return NextResponse.redirect(
        new URL(`/organizations/${organizationId}/integrations/linear?error=sso_required`, APP_URL)
      );
    }
    return NextResponse.redirect(new URL('/integrations?error=unauthorized', APP_URL));
  }

  return NextResponse.redirect(
    new URL(getPlatformOAuthConnectPath(PLATFORM.LINEAR, { organizationId }), APP_URL)
  );
}
