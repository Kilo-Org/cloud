import { NextResponse, type NextRequest } from 'next/server';
import { captureException, captureMessage } from '@sentry/nextjs';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  consumeGitHubConnectionOAuthState,
  verifyGitHubConnectionOAuthState,
} from '@/lib/integrations/github/connection-state';
import {
  completeGitHubConnectionAttempt,
  recordGitHubConnectionDiscovery,
} from '@/lib/integrations/github/connection-service';
import { exchangeGitHubOAuthCode } from '@/lib/integrations/platforms/github/adapter';
import { getGitHubAppCredentials } from '@/lib/integrations/platforms/github/app-selector';
import { isInstallationAdministrationListingOverflow } from '@/lib/integrations/platforms/github/listing-budget';
import {
  discoverAuthorizedGitHubInstallations,
  verifyGitHubInstallationAuthorization,
} from '@/lib/integrations/github/installation-authorization';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { github_connection_attempts } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { safeCallbackContext } from '@/lib/integrations/oauth/callback-safety';
import {
  OrganizationSsoRequiredError,
  assertOAuthOrganizationSso,
  buildInteractiveOrganizationSsoContext,
  signedOrganizationScopeMismatchResponse,
} from '@/lib/integrations/oauth/common';

type CallbackStage =
  | 'authorize_owner'
  | 'exchange_oauth_code'
  | 'load_app_credentials'
  | 'discover_installations'
  | 'record_discovery'
  | 'verify_installation_authorization'
  | 'complete_connection_attempt';

type CallbackFailureReason =
  | 'authorization_revoked'
  | 'installation_listing_too_large'
  | 'connection_failed';

type CallbackAttempt = {
  id: string;
  owner_type: 'org' | 'user';
  github_app_type: 'standard' | 'lite';
};

function redirect(path: string, error?: string) {
  const url = new URL(path, APP_URL);
  if (error) url.searchParams.set('github_connection_error', error);
  return NextResponse.redirect(url);
}

function reportCallbackFailure(options: {
  error: unknown;
  stage: CallbackStage;
  reason: CallbackFailureReason;
  attempt: CallbackAttempt;
  flowStage: 'discover' | 'confirm';
  searchParams: URLSearchParams;
}) {
  const { error, stage, reason, attempt, flowStage, searchParams } = options;
  const tags = {
    endpoint: 'github/connection/callback',
    stage,
    reason,
    flowStage,
    ownerType: attempt.owner_type,
    githubAppType: attempt.github_app_type,
  };
  const extra = {
    ...safeCallbackContext(searchParams),
    attemptId: attempt.id,
    errorName: error instanceof Error ? error.name : 'UnknownError',
  };
  console.error('GitHub connection callback failed', { ...tags, ...extra });
  captureException(new Error('GitHub connection callback failed'), { tags, extra });
}

export async function GET(request: NextRequest) {
  const auth = await getUserFromAuth({ adminOnly: false });
  if (auth.authFailedResponse) return NextResponse.redirect(new URL('/users/sign_in', APP_URL));
  const { user } = auth;
  const ssoContext = buildInteractiveOrganizationSsoContext(auth);
  const rawState = request.nextUrl.searchParams.get('state');
  // Verify the signed payload first so a tenant mismatch cannot burn the
  // single-use PKCE verifier before the request is refused.
  const verifiedState = await verifyGitHubConnectionOAuthState(rawState, user.id);
  if (!verifiedState) return redirect('/github-app', 'invalid_state');
  const [attempt] = await db
    .select()
    .from(github_connection_attempts)
    .where(eq(github_connection_attempts.id, verifiedState.attemptId))
    .limit(1);
  if (
    !attempt ||
    attempt.kilo_user_id !== user.id ||
    attempt.consumed_at ||
    new Date(attempt.expires_at) <= new Date()
  )
    return redirect('/github-app', 'invalid_attempt');
  const path =
    attempt.owner_type === 'org'
      ? `/organizations/${attempt.owner_id}/integrations/github`
      : '/integrations/github';
  const scopeMismatch = signedOrganizationScopeMismatchResponse(
    auth,
    attempt.owner_type === 'org' ? attempt.owner_id : undefined
  );
  if (scopeMismatch) return scopeMismatch;
  const state = await consumeGitHubConnectionOAuthState(rawState, user.id);
  if (state.status === 'storage_error') {
    const tags = {
      endpoint: 'github/connection/callback',
      stage: 'consume_state',
      reason: state.reason,
    };
    const extra = { ...safeCallbackContext(request.nextUrl.searchParams), attemptId: attempt.id };
    console.error('GitHub connection callback storage failed', { ...tags, ...extra });
    captureMessage('GitHub connection callback storage failure', { level: 'error', tags, extra });
    return redirect(path, 'connection_failed');
  }
  if (state.status === 'invalid') return redirect('/github-app', 'invalid_state');
  if (request.nextUrl.searchParams.get('error')) return redirect(path, 'access_denied');
  const code = request.nextUrl.searchParams.get('code');
  if (!code || !/^[A-Za-z0-9._~+/-]{1,2048}$/.test(code)) return redirect(path, 'missing_code');
  try {
    // Binding an organization connection is membership-only: OAuth state and
    // staff grants never stand in for a manage membership.
    if (attempt.owner_type === 'org') {
      await ensureMemberOrganizationAccess(user, attempt.owner_id, ORGANIZATION_MANAGE_ROLES);
      await assertOAuthOrganizationSso(ssoContext, attempt.owner_id);
    } else if (attempt.owner_id !== user.id) {
      return redirect(path, 'authorization_revoked');
    }
  } catch (error) {
    if (error instanceof OrganizationSsoRequiredError) {
      return redirect(path, 'sso_required');
    }
    reportCallbackFailure({
      error,
      stage: 'authorize_owner',
      reason: 'authorization_revoked',
      attempt,
      flowStage: state.stage,
      searchParams: request.nextUrl.searchParams,
    });
    return redirect(path, 'authorization_revoked');
  }
  let stage: CallbackStage = 'exchange_oauth_code';
  try {
    const oauth = await exchangeGitHubOAuthCode(
      code,
      attempt.github_app_type,
      state.codeVerifier,
      new URL('/api/integrations/github/connection/callback', APP_URL).toString()
    );
    stage = 'load_app_credentials';
    const credentials = await getGitHubAppCredentials(attempt.github_app_type);
    if (state.stage === 'discover') {
      stage = 'discover_installations';
      const discovery = await discoverAuthorizedGitHubInstallations({
        accessToken: oauth.accessToken,
        githubAppType: attempt.github_app_type,
        expectedAppId: credentials.appId,
      });
      stage = 'record_discovery';
      await recordGitHubConnectionDiscovery({
        attemptId: attempt.id,
        userId: user.id,
        githubUserId: discovery.identity.id,
        candidates: discovery.candidates,
      });
      const url = new URL(path, APP_URL);
      url.searchParams.set('github_connection_attempt', attempt.id);
      return NextResponse.redirect(url);
    }
    if (!attempt.selected_installation_id) return redirect(path, 'invalid_selection');
    stage = 'verify_installation_authorization';
    const proof = await verifyGitHubInstallationAuthorization({
      accessToken: oauth.accessToken,
      githubAppType: attempt.github_app_type,
      expectedAppId: credentials.appId,
      installationId: attempt.selected_installation_id,
    });
    if (!proof || proof.identity.id !== attempt.github_user_id)
      return redirect(path, 'authorization_revoked');
    stage = 'complete_connection_attempt';
    const completed = await completeGitHubConnectionAttempt({
      attemptId: attempt.id,
      userId: user.id,
      githubUserId: proof.identity.id,
      candidate: proof.candidate,
      authorizeOwner: async owner => {
        if (owner.type === 'org') {
          await ensureMemberOrganizationAccess(user, owner.id, ORGANIZATION_MANAGE_ROLES);
          await assertOAuthOrganizationSso(ssoContext, owner.id);
        } else if (owner.id !== user.id) {
          throw new Error('GitHub connection owner authorization changed');
        }
      },
    });
    if (!completed.ok) return redirect(path, completed.reason);
    return redirect(`${path}?github_connection=success`);
  } catch (error) {
    if (error instanceof OrganizationSsoRequiredError) {
      return redirect(path, 'sso_required');
    }
    const reason = isInstallationAdministrationListingOverflow(error)
      ? 'installation_listing_too_large'
      : 'connection_failed';
    reportCallbackFailure({
      error,
      stage,
      reason,
      attempt,
      flowStage: state.stage,
      searchParams: request.nextUrl.searchParams,
    });
    return redirect(path, reason);
  }
}
