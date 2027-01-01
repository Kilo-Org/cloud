import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { canonicalOrganizationIdSchema } from '@kilocode/app-shared/organizations';
import { captureException, captureMessage } from '@sentry/nextjs';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import {
  assertOAuthOrganizationSso,
  buildInteractiveOrganizationSsoContext,
  OrganizationSsoRequiredError,
  signedOrganizationScopeMismatchResponse,
} from '@/lib/integrations/oauth/common';
import { getActiveInstance, getActiveOrgInstance } from '@/lib/kiloclaw/instance-registry';
import { clearKiloClawGoogleOAuthConnection } from '@/lib/kiloclaw/google-oauth-connections';
import { KiloClawInternalClient } from '@/lib/kiloclaw/kiloclaw-internal-client';
import {
  buildGoogleOAuthSettingsPath,
  GOOGLE_OAUTH_ERROR_CODE,
  GOOGLE_OAUTH_SUCCESS_CODE,
} from '@/lib/integrations/google/oauth-outcomes';

function isSameOriginMutation(request: NextRequest): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return false;

  try {
    return new URL(origin).origin === new URL(APP_URL).origin;
  } catch {
    return false;
  }
}

export async function POST(request: NextRequest) {
  let organizationId: string | undefined;

  try {
    if (!isSameOriginMutation(request)) {
      return NextResponse.redirect(
        new URL(
          buildGoogleOAuthSettingsPath(undefined, 'error', GOOGLE_OAUTH_ERROR_CODE.INVALID_ORIGIN),
          APP_URL
        ),
        303
      );
    }

    // Disconnect revokes stored OAuth credentials, so authenticated owners can perform it after billing access expires.
    const auth = await getUserFromAuth({
      adminOnly: false,
    });
    if (auth.authFailedResponse) {
      return NextResponse.redirect(new URL('/users/sign_in', APP_URL), 303);
    }
    const { user } = auth;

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
          ),
          303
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
          return NextResponse.redirect(
            new URL(
              buildGoogleOAuthSettingsPath(
                organizationId,
                'error',
                GOOGLE_OAUTH_ERROR_CODE.UNAUTHORIZED
              ),
              APP_URL
            ),
            303
          );
        }
        throw error;
      }
    }

    const instance = organizationId
      ? await getActiveOrgInstance(user.id, organizationId)
      : await getActiveInstance(user.id);

    if (!instance) {
      captureMessage('Google disconnect missing active KiloClaw instance', {
        level: 'warning',
        tags: { endpoint: 'google/disconnect', source: 'google_oauth' },
        extra: {
          userId: user.id,
          organizationId,
        },
      });

      return NextResponse.redirect(
        new URL(
          buildGoogleOAuthSettingsPath(
            organizationId,
            'error',
            GOOGLE_OAUTH_ERROR_CODE.MISSING_INSTANCE
          ),
          APP_URL
        ),
        303
      );
    }

    console.log('[google-disconnect] removing connection', {
      instanceId: instance.id,
      userId: user.id,
      organizationId: organizationId ?? null,
    });

    // Revoke broker credentials first so disconnect fails closed if any later
    // cleanup step errors.
    await clearKiloClawGoogleOAuthConnection(instance.id);

    const kiloclawClient = new KiloClawInternalClient();
    await kiloclawClient.clearGoogleOAuthConnection(user.id, instance.id);

    return NextResponse.redirect(
      new URL(
        buildGoogleOAuthSettingsPath(
          organizationId,
          'success',
          GOOGLE_OAUTH_SUCCESS_CODE.GOOGLE_DISCONNECTED
        ),
        APP_URL
      ),
      303
    );
  } catch (error) {
    console.error('Error disconnecting Google OAuth:', error);

    captureException(error, {
      tags: {
        endpoint: 'google/disconnect',
        source: 'google_oauth',
      },
      extra: {
        organizationId,
      },
    });

    return NextResponse.redirect(
      new URL(
        buildGoogleOAuthSettingsPath(
          organizationId,
          'error',
          GOOGLE_OAUTH_ERROR_CODE.DISCONNECT_FAILED
        ),
        APP_URL
      ),
      303
    );
  }
}

export async function GET() {
  return NextResponse.redirect(
    new URL(
      buildGoogleOAuthSettingsPath(undefined, 'error', GOOGLE_OAUTH_ERROR_CODE.METHOD_NOT_ALLOWED),
      APP_URL
    )
  );
}
