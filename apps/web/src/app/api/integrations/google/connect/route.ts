import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { canonicalOrganizationIdSchema } from '@kilocode/app-shared/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import {
  assertOAuthOrganizationSso,
  buildInteractiveOrganizationSsoContext,
  OrganizationSsoRequiredError,
  signedOrganizationScopeMismatchResponse,
} from '@/lib/integrations/oauth/common';
import { requireKiloClawAccess } from '@/lib/kiloclaw/access-gate';
import { requireOrganizationKiloClawComputeEntitlement } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { getActiveInstance, getActiveOrgInstance } from '@/lib/kiloclaw/instance-registry';
import { buildGoogleOAuthUrl } from '@/lib/integrations/google-service';
import {
  createGoogleOAuthState,
  isSafeGoogleOAuthReturnTo,
} from '@/lib/integrations/google/oauth-state';
import { DEFAULT_GOOGLE_CAPABILITIES } from '@/lib/integrations/google/capabilities';
import {
  buildGoogleOAuthSettingsPath,
  GOOGLE_OAUTH_ERROR_CODE,
} from '@/lib/integrations/google/oauth-outcomes';
import { captureException, captureMessage } from '@sentry/nextjs';
import type { Owner } from '@/lib/integrations/core/types';

/**
 * Google OAuth Connect
 *
 * Initiates the Google OAuth authorization flow with a signed state payload
 * that binds the flow to user, owner context, instance, and capability set.
 *
 * Query params:
 * - organizationId: optional organization UUID
 */
export async function GET(request: NextRequest) {
  let organizationId: string | undefined;

  try {
    const auth = await getUserFromAuth({
      adminOnly: false,
    });
    if (auth.authFailedResponse) {
      return NextResponse.redirect(new URL('/users/sign_in', APP_URL));
    }
    const { user } = auth;

    const capabilities = [...DEFAULT_GOOGLE_CAPABILITIES];

    const organizationIdParam = request.nextUrl.searchParams.get('organizationId');
    const scopeMismatch = signedOrganizationScopeMismatchResponse(auth, organizationIdParam);
    if (scopeMismatch) return scopeMismatch;
    if (organizationIdParam) {
      const parsedOrgId = canonicalOrganizationIdSchema.safeParse(organizationIdParam);
      if (!parsedOrgId.success) {
        return NextResponse.redirect(
          new URL(
            buildGoogleOAuthSettingsPath(
              undefined,
              'error',
              GOOGLE_OAUTH_ERROR_CODE.INVALID_ORGANIZATION
            ),
            APP_URL
          )
        );
      }
      organizationId = parsedOrgId.data;
      await ensureMemberOrganizationAccess(user, organizationId);
      try {
        await assertOAuthOrganizationSso(
          buildInteractiveOrganizationSsoContext(auth),
          organizationId
        );
      } catch (error) {
        if (error instanceof OrganizationSsoRequiredError) {
          const redirectPath = buildGoogleOAuthSettingsPath(
            organizationId,
            'error',
            GOOGLE_OAUTH_ERROR_CODE.UNAUTHORIZED
          );
          return NextResponse.redirect(new URL(redirectPath, APP_URL));
        }
        throw error;
      }
      await requireOrganizationKiloClawComputeEntitlement(organizationId);
    } else {
      await requireKiloClawAccess(user.id);
    }

    const owner: Owner = organizationId
      ? { type: 'org', id: organizationId }
      : { type: 'user', id: user.id };

    const instance = organizationId
      ? await getActiveOrgInstance(user.id, organizationId)
      : await getActiveInstance(user.id);

    if (!instance) {
      captureMessage('Google connect missing active KiloClaw instance', {
        level: 'warning',
        tags: { endpoint: 'google/connect', source: 'google_oauth' },
        extra: {
          userId: user.id,
          organizationId,
          capabilities,
        },
      });

      const redirectPath = buildGoogleOAuthSettingsPath(
        organizationId,
        'error',
        GOOGLE_OAUTH_ERROR_CODE.MISSING_INSTANCE
      );
      return NextResponse.redirect(new URL(redirectPath, APP_URL));
    }

    const returnToParam = request.nextUrl.searchParams.get('returnTo');
    const returnTo =
      returnToParam && isSafeGoogleOAuthReturnTo(returnToParam) ? returnToParam : undefined;

    const state = await createGoogleOAuthState(
      {
        owner,
        instanceId: instance.id,
        capabilities,
        ...(returnTo ? { returnTo } : {}),
      },
      user.id
    );

    const oauthUrl = await buildGoogleOAuthUrl(state, capabilities);
    return NextResponse.redirect(oauthUrl);
  } catch (error) {
    console.error('Error initiating Google OAuth flow:', error);

    captureException(error, {
      tags: {
        endpoint: 'google/connect',
        source: 'google_oauth',
      },
      extra: {
        organizationId,
      },
    });

    const redirectPath = buildGoogleOAuthSettingsPath(
      organizationId,
      'error',
      GOOGLE_OAUTH_ERROR_CODE.OAUTH_INIT_FAILED
    );
    return NextResponse.redirect(new URL(redirectPath, APP_URL));
  }
}
