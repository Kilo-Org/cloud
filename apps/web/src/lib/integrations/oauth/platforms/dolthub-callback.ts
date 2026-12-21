import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { captureException, captureMessage } from '@sentry/nextjs';
import {
  exchangeDoltHubOAuthCode,
  upsertDoltHubInstallation,
} from '@/lib/integrations/dolthub-service';
import { verifyOAuthState } from '@/lib/integrations/oauth-state';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { safeCallbackContext } from '@/lib/integrations/oauth/callback-safety';
import {
  appendIntegrationOAuthRedirectQuery,
  assertOAuthOrganizationSso,
  buildIntegrationOAuthRedirectPath,
  buildIntegrationOAuthRedirectPathFromState,
  buildInteractiveOrganizationSsoContext,
  organizationAccessDenialErrorCode,
  parseOAuthStateOwner,
  signedOrganizationScopeMismatchResponse,
} from '@/lib/integrations/oauth/common';

/**
 * DoltHub OAuth Callback
 *
 * Called when user completes the DoltHub OAuth flow.
 * Exchanges the authorization code for tokens and stores the integration.
 */
export async function handleDoltHubOAuthCallback(request: NextRequest) {
  try {
    const auth = await getUserFromAuth({ adminOnly: false });
    if (auth.authFailedResponse) {
      return NextResponse.redirect(new URL('/users/sign_in', APP_URL));
    }
    const user = auth.user;

    const searchParams = request.nextUrl.searchParams;
    const code = searchParams.get('code');
    const state = searchParams.get('state');
    const error = searchParams.get('error');

    // Callback diagnostics use the shared callback context.
    const callbackContext = safeCallbackContext(searchParams);

    if (error) {
      captureMessage('DoltHub OAuth error', {
        level: 'warning',
        tags: { endpoint: 'dolthub/callback', source: 'dolthub_oauth' },
        extra: { error, ...callbackContext },
      });

      return NextResponse.redirect(
        new URL(
          await buildIntegrationOAuthRedirectPathFromState(
            PLATFORM.DOLTHUB,
            state,
            `error=${encodeURIComponent(error)}`
          ),
          APP_URL
        )
      );
    }

    if (!code) {
      captureMessage('DoltHub callback missing code', {
        level: 'warning',
        tags: { endpoint: 'dolthub/callback', source: 'dolthub_oauth' },
        extra: callbackContext,
      });

      return NextResponse.redirect(
        new URL(
          await buildIntegrationOAuthRedirectPathFromState(
            PLATFORM.DOLTHUB,
            state,
            'error=missing_code'
          ),
          APP_URL
        )
      );
    }

    const verified = await verifyOAuthState(state);
    if (!verified) {
      captureMessage('DoltHub callback invalid or tampered state signature', {
        level: 'warning',
        tags: { endpoint: 'dolthub/callback', source: 'dolthub_oauth' },
        extra: callbackContext,
      });
      return NextResponse.redirect(new URL('/integrations?error=invalid_state', APP_URL));
    }

    if (verified.userId !== user.id) {
      captureMessage('DoltHub callback user mismatch (possible CSRF)', {
        level: 'warning',
        tags: { endpoint: 'dolthub/callback', source: 'dolthub_oauth' },
        extra: { stateUserId: verified.userId, sessionUserId: user.id },
      });
      return NextResponse.redirect(new URL('/integrations?error=unauthorized', APP_URL));
    }

    if (verified.provider !== PLATFORM.DOLTHUB) {
      captureMessage('DoltHub callback state minted for another flow', {
        level: 'warning',
        tags: { endpoint: 'dolthub/callback', source: 'dolthub_oauth' },
        extra: { ...callbackContext, mintedProvider: verified.provider },
      });
      return NextResponse.redirect(new URL('/integrations?error=invalid_state', APP_URL));
    }

    const ownerStr = verified.owner;
    const owner = parseOAuthStateOwner(ownerStr);
    if (!owner) {
      captureMessage('DoltHub callback missing or invalid owner in state', {
        level: 'warning',
        tags: { endpoint: 'dolthub/callback', source: 'dolthub_oauth' },
        extra: { code: '***', owner: ownerStr },
      });
      return NextResponse.redirect(new URL('/integrations?error=invalid_state', APP_URL));
    }

    const scopeMismatch = signedOrganizationScopeMismatchResponse(
      auth,
      owner.type === 'org' ? owner.id : undefined
    );
    if (scopeMismatch) return scopeMismatch;

    if (owner.type === 'org') {
      // The organization row stores the shared DoltHub access token, so
      // installing or replacing it needs the role that governs integrations,
      // not just membership.
      await ensureMemberOrganizationAccess(user, owner.id, ORGANIZATION_BILLING_ROLES);
      await assertOAuthOrganizationSso(buildInteractiveOrganizationSsoContext(auth), owner.id);
    } else if (user.id !== owner.id) {
      return NextResponse.redirect(new URL('/integrations?error=unauthorized', APP_URL));
    }

    const tokens = await exchangeDoltHubOAuthCode(code);

    await upsertDoltHubInstallation({
      owner,
      tokens,
    });

    const successPath = verified.returnTo
      ? appendIntegrationOAuthRedirectQuery(verified.returnTo, 'success=installed')
      : buildIntegrationOAuthRedirectPath(PLATFORM.DOLTHUB, owner, 'success=installed');

    return NextResponse.redirect(new URL(successPath, APP_URL));
  } catch (error) {
    console.error('Error handling DoltHub OAuth callback:', error);

    const searchParams = request.nextUrl.searchParams;
    const state = searchParams.get('state');

    // An organization-role denial is an expected outcome, not an incident.
    const denialCode = organizationAccessDenialErrorCode(error);
    if (denialCode) {
      return NextResponse.redirect(
        new URL(
          await buildIntegrationOAuthRedirectPathFromState(
            PLATFORM.DOLTHUB,
            state,
            `error=${denialCode}`
          ),
          APP_URL
        )
      );
    }

    captureException(error, {
      tags: {
        endpoint: 'dolthub/callback',
        source: 'dolthub_oauth',
      },
      extra: safeCallbackContext(searchParams),
    });

    return NextResponse.redirect(
      new URL(
        await buildIntegrationOAuthRedirectPathFromState(
          PLATFORM.DOLTHUB,
          state,
          'error=installation_failed'
        ),
        APP_URL
      )
    );
  }
}
