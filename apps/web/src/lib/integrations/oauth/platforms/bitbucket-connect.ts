import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { PLATFORM } from '@/lib/integrations/core/constants';
import type { Owner } from '@/lib/integrations/core/types';
import { buildBitbucketOAuthUrl } from '@/lib/integrations/platforms/bitbucket/adapter';
import { createOAuthState } from '@/lib/integrations/oauth-state';
import {
  OrganizationSsoRequiredError,
  assertOAuthOrganizationSso,
  buildIntegrationOAuthConnectErrorPath,
  buildInteractiveOrganizationSsoContext,
  OrganizationIdSchema,
  invalidOrganizationIdResponse,
  parseOptionalOrganizationId,
  redirectToSignInForOAuthConnect,
  signedOrganizationScopeMismatchResponse,
} from '@/lib/integrations/oauth/common';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';

function detailPath(organizationId: string | null): string {
  return organizationId && OrganizationIdSchema.safeParse(organizationId).success
    ? `/organizations/${organizationId}/integrations/bitbucket`
    : '/integrations/bitbucket';
}

export async function handleBitbucketOAuthConnect(request: NextRequest): Promise<Response> {
  const parsed = parseOptionalOrganizationId(request.nextUrl.searchParams.get('organizationId'));
  if (!parsed.ok) return invalidOrganizationIdResponse();
  const { organizationId } = parsed;

  try {
    const auth = await getUserFromAuth({ adminOnly: false });
    if (auth.authFailedResponse) {
      return redirectToSignInForOAuthConnect(request, detailPath(organizationId));
    }
    const scopeMismatch = signedOrganizationScopeMismatchResponse(auth, organizationId);
    if (scopeMismatch) return scopeMismatch;

    const user = auth.user;
    const owner: Owner = organizationId
      ? { type: 'org', id: organizationId }
      : { type: 'user', id: user.id };
    if (owner.type === 'org') {
      await ensureMemberOrganizationAccess(user, owner.id, ORGANIZATION_BILLING_ROLES);
      await assertOAuthOrganizationSso(buildInteractiveOrganizationSsoContext(auth), owner.id);
    }

    const returnToParam = request.nextUrl.searchParams.get('returnTo');
    const returnTo = returnToParam ? validateReturnPath(returnToParam) : null;
    const state = await createOAuthState(
      `${owner.type}_${owner.id}`,
      user.id,
      returnTo ?? undefined,
      {
        provider: 'bitbucket',
      }
    );
    return NextResponse.redirect(buildBitbucketOAuthUrl(state));
  } catch (error) {
    if (error instanceof OrganizationSsoRequiredError) {
      return NextResponse.redirect(
        new URL(
          buildIntegrationOAuthConnectErrorPath(PLATFORM.BITBUCKET, organizationId, 'sso_required'),
          APP_URL
        )
      );
    }
    captureException(error, {
      tags: { endpoint: 'bitbucket/connect', source: 'bitbucket_oauth' },
      extra: { hasOrganizationId: Boolean(organizationId) },
    });
    return NextResponse.redirect(
      new URL(
        buildIntegrationOAuthConnectErrorPath(
          PLATFORM.BITBUCKET,
          organizationId,
          'oauth_init_failed'
        ),
        APP_URL
      )
    );
  }
}
