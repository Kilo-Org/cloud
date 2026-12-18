import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { captureException, captureMessage } from '@sentry/nextjs';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import type { Owner } from '@/lib/integrations/core/types';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  appendIntegrationOAuthRedirectQuery,
  assertOAuthOrganizationSso,
  buildInteractiveOrganizationSsoContext,
  organizationAccessDenialErrorCode,
  parseOAuthStateOwner,
} from '@/lib/integrations/oauth/common';
import { verifyOAuthState } from '@/lib/integrations/oauth-state';
import { safeCallbackContext, validOAuthCode } from '@/lib/integrations/oauth/callback-safety';
import {
  exchangeBitbucketOAuthCode,
  fetchBitbucketUser,
  fetchBitbucketWorkspaces,
} from '@/lib/integrations/platforms/bitbucket/adapter';
import {
  BitbucketIntegrationAuthorizationError,
  BitbucketIntegrationConnectionConflictError,
  storeBitbucketIntegration,
} from '@/lib/integrations/platforms/bitbucket/credentials';
import { scheduleBitbucketRepositoryCachePrime } from '@/lib/integrations/platforms/bitbucket/repository-cache';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import type { User } from '@kilocode/db/schema';

type CallbackState = { owner: string; returnTo?: string };
type CallbackPhase =
  | 'authenticate'
  | 'authorize_owner'
  | 'token_exchange'
  | 'provider_profile'
  | 'store_integration';

function redirectWithStatus(
  state: CallbackState | null,
  key: 'success' | 'error',
  value: string
): NextResponse {
  const owner = state ? parseOAuthStateOwner(state.owner) : null;
  const defaultPath =
    owner?.type === 'org'
      ? `/organizations/${owner.id}/integrations/bitbucket`
      : '/integrations/bitbucket';
  const path = state?.returnTo
    ? appendIntegrationOAuthRedirectQuery(state.returnTo, `${key}=${encodeURIComponent(value)}`)
    : `${defaultPath}?${key}=${encodeURIComponent(value)}`;
  return NextResponse.redirect(new URL(path, APP_URL));
}

// Storing an organization credential is membership-only: OAuth state and staff
// grants never stand in for an owner or billing membership.
async function authorizeOwner(
  owner: Owner,
  user: User,
  organizationSsoContext: Parameters<typeof assertOAuthOrganizationSso>[0]
): Promise<void> {
  if (owner.type === 'user') {
    if (owner.id !== user.id) throw new Error('OAuth owner mismatch');
    return;
  }
  await ensureMemberOrganizationAccess(user, owner.id, ORGANIZATION_BILLING_ROLES);
  await assertOAuthOrganizationSso(organizationSsoContext, owner.id);
}

export async function handleBitbucketOAuthCallback(request: NextRequest): Promise<Response> {
  const searchParams = request.nextUrl.searchParams;
  const verifiedState = await verifyOAuthState(searchParams.get('state'));
  let callbackPhase: CallbackPhase = 'authenticate';

  try {
    const auth = await getUserFromAuth({ adminOnly: false });
    if (auth.authFailedResponse) {
      return NextResponse.redirect(new URL('/users/sign_in', APP_URL));
    }
    const { user, scopedUtsBrowserSession, utsBrowserSession, webSessionId, webSessionPepper } =
      auth;
    // The response runs in this request's `after()`: capture the verified UTS browser authority
    // (the handle and pepper binding, never a token) so the prime mints its own scope later.
    // `scopedUtsBrowserSession` is the verified scoped bit; a bare UTS family cookie during the
    // transition does not carry it and must not schedule a UTS prime.
    const mint =
      scopedUtsBrowserSession === true &&
      utsBrowserSession !== undefined &&
      webSessionId !== undefined &&
      webSessionPepper !== undefined
        ? {
            userId: user.id,
            headersList: request.headers,
            scopedUtsBrowserSession: true,
            utsBrowserSession,
            webSessionId,
            webSessionPepper,
          }
        : undefined;

    if (!verifiedState) {
      captureMessage('Bitbucket OAuth callback invalid state', {
        level: 'warning',
        tags: { endpoint: 'bitbucket/callback', source: 'bitbucket_oauth' },
        extra: safeCallbackContext(searchParams),
      });
      return redirectWithStatus(null, 'error', 'invalid_state');
    }

    const owner = parseOAuthStateOwner(verifiedState.owner);
    if (verifiedState.provider !== PLATFORM.BITBUCKET) {
      captureMessage('Bitbucket OAuth callback state minted for another flow', {
        level: 'warning',
        tags: { endpoint: 'bitbucket/callback', source: 'bitbucket_oauth' },
        extra: safeCallbackContext(searchParams),
      });
      return redirectWithStatus(null, 'error', 'invalid_state');
    }
    if (verifiedState.userId !== user.id || !owner) {
      return redirectWithStatus(verifiedState, 'error', 'unauthorized');
    }
    callbackPhase = 'authorize_owner';
    try {
      await authorizeOwner(owner, user, buildInteractiveOrganizationSsoContext(auth));
    } catch (error) {
      const denialCode = organizationAccessDenialErrorCode(error);
      if (denialCode === 'sso_required') {
        return redirectWithStatus(verifiedState, 'error', denialCode);
      }
      if (denialCode || (error instanceof Error && error.message === 'OAuth owner mismatch')) {
        return redirectWithStatus(verifiedState, 'error', 'unauthorized');
      }
      throw error;
    }

    if (searchParams.get('error')) {
      return redirectWithStatus(verifiedState, 'error', 'authorization_cancelled');
    }

    const code = validOAuthCode(searchParams.get('code'));
    if (!code) {
      return redirectWithStatus(verifiedState, 'error', 'missing_code');
    }

    callbackPhase = 'token_exchange';
    const tokens = await exchangeBitbucketOAuthCode(code);
    callbackPhase = 'provider_profile';
    const [bitbucketUser, availableWorkspaces] = await Promise.all([
      fetchBitbucketUser(tokens.accessToken),
      fetchBitbucketWorkspaces(tokens.accessToken),
    ]);
    if (availableWorkspaces.length === 0) {
      return redirectWithStatus(verifiedState, 'error', 'no_workspaces');
    }

    callbackPhase = 'store_integration';
    const storedIntegration = await storeBitbucketIntegration({
      owner,
      authorizedByUserId: user.id,
      bitbucketUser,
      tokens,
      availableWorkspaces,
    });

    if (storedIntegration.status === 'connected') {
      scheduleBitbucketRepositoryCachePrime({
        owner,
        kiloUserId: user.id,
        integrationId: storedIntegration.integrationId,
        ...(mint === undefined ? {} : { mint }),
      });
    }

    return redirectWithStatus(verifiedState, 'success', storedIntegration.status);
  } catch (error) {
    if (error instanceof BitbucketIntegrationAuthorizationError) {
      return redirectWithStatus(verifiedState, 'error', 'unauthorized');
    }
    if (error instanceof BitbucketIntegrationConnectionConflictError) {
      return redirectWithStatus(verifiedState, 'error', 'connection_exists');
    }

    const callbackContext = safeCallbackContext(searchParams);
    if (process.env.NODE_ENV === 'development') {
      console.error('Bitbucket OAuth callback failed', {
        phase: callbackPhase,
        errorName: error instanceof Error ? error.name : 'UnknownError',
        errorMessage: error instanceof Error ? error.message : 'Unknown error',
        ...callbackContext,
      });
    }
    captureException(error, {
      tags: { endpoint: 'bitbucket/callback', source: 'bitbucket_oauth' },
      extra: { phase: callbackPhase, ...callbackContext },
    });
    return redirectWithStatus(verifiedState, 'error', 'connection_failed');
  }
}
