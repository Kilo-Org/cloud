import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { captureException, captureMessage } from '@sentry/nextjs';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { GitHubIdentityConflictError } from '@kilocode/db/github-identity';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { consumeGitHubUserAuthorizationState } from '@/lib/integrations/platforms/github/user-authorization-state';
import { exchangeAndStoreGitHubUserAuthorization } from '@/lib/integrations/platforms/github/user-authorization';
import { githubForgeGrantConsent } from '@/lib/integrations/platforms/github/forge-grant';
import { oauthStateHash, validOAuthCode } from '@/lib/integrations/oauth/callback-safety';
import { signedOrganizationScopeMismatchResponse } from '@/lib/integrations/oauth/common';

function redirectWithStatus(key: 'success' | 'error', value: string): NextResponse {
  const target = new URL('/integrations/github', APP_URL);
  target.searchParams.set(key, value);
  target.searchParams.set('flow', 'user-connect');
  return NextResponse.redirect(target);
}

function safeCallbackContext(searchParams: URLSearchParams) {
  const state = searchParams.get('state');
  return {
    hasCode: Boolean(searchParams.get('code')),
    hasState: Boolean(state),
    stateHash: oauthStateHash(state),
    hasProviderError: Boolean(searchParams.get('error')),
  };
}

type CallbackStage = 'authenticate_user' | 'consume_state' | 'exchange_and_store_authorization';

export async function GET(request: NextRequest) {
  let stage: CallbackStage = 'authenticate_user';
  try {
    const auth = await getUserFromAuth({ adminOnly: false });
    const { user, authFailedResponse } = auth;
    if (authFailedResponse) {
      return NextResponse.redirect(new URL('/users/sign_in', APP_URL));
    }

    const scopeMismatch = signedOrganizationScopeMismatchResponse(auth, undefined);
    if (scopeMismatch) return scopeMismatch;

    const searchParams = request.nextUrl.searchParams;
    if (searchParams.get('error')) {
      return redirectWithStatus('error', 'authorization_cancelled');
    }

    const code = validOAuthCode(searchParams.get('code'));
    if (!code) {
      return redirectWithStatus('error', 'missing_code');
    }

    stage = 'consume_state';
    const state = await consumeGitHubUserAuthorizationState(searchParams.get('state'), user.id);
    if (state.status === 'storage_error') {
      captureMessage('GitHub user authorization callback storage failure', {
        level: 'error',
        tags: { endpoint: 'github/user-connect/callback', stage, reason: state.reason },
        extra: safeCallbackContext(searchParams),
      });
      return redirectWithStatus('error', 'connection_failed');
    }
    if (state.status === 'invalid') {
      captureMessage('GitHub user authorization callback invalid state', {
        level: 'warning',
        tags: { endpoint: 'github/user-connect/callback', stage, reason: state.reason },
        extra: safeCallbackContext(searchParams),
      });
      return redirectWithStatus(
        'error',
        state.reason === 'user_mismatch' ? 'account_mismatch' : 'invalid_state'
      );
    }

    stage = 'exchange_and_store_authorization';
    const result = await exchangeAndStoreGitHubUserAuthorization({
      kiloUserId: user.id,
      code,
      codeVerifier: state.codeVerifier,
      expected: state.expected,
      forgeGrantConsent: githubForgeGrantConsent(request.headers, user.id),
    });
    if (result.status !== 'connected') {
      return redirectWithStatus('error', result.status);
    }

    return redirectWithStatus('success', 'user_connected');
  } catch (error) {
    // The identity changed during the round trip. The user starts a new connection.
    if (error instanceof GitHubIdentityConflictError) {
      return redirectWithStatus('error', 'connection_conflict');
    }
    captureException(new Error('GitHub user authorization callback failed'), {
      tags: { endpoint: 'github/user-connect/callback', stage, reason: 'operation_failed' },
      extra: safeCallbackContext(request.nextUrl.searchParams),
    });
    return redirectWithStatus('error', 'connection_failed');
  }
}
