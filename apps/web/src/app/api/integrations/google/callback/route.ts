import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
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
import { requireKiloClawAccess } from '@/lib/kiloclaw/access-gate';
import { requireOrganizationKiloClawComputeEntitlement } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { getInstanceById } from '@/lib/kiloclaw/instance-registry';
import {
  exchangeGoogleOAuthCode,
  GoogleOAuthCapabilityScopesNotGrantedError,
} from '@/lib/integrations/google-service';
import {
  type VerifiedGoogleOAuthState,
  verifyGoogleOAuthState,
} from '@/lib/integrations/google/oauth-state';
import { upsertKiloClawGoogleOAuthConnection } from '@/lib/kiloclaw/google-oauth-connections';
import { KiloClawInternalClient } from '@/lib/kiloclaw/kiloclaw-internal-client';
import { oauthStateHash, validOAuthCode } from '@/lib/integrations/oauth/callback-safety';

/**
 * Build the post-OAuth redirect path. The query-string fragment is appended
 * verbatim — callers MUST pass an already-URL-safe `key=value` string. Static
 * literals (e.g. `'error=missing_code'`) are safe; dynamic values must come
 * from `sanitizeOAuthProviderError` (which encodes) or be similarly
 * pre-encoded. For raw key/value pairs use `appendQueryParam` instead.
 */
function buildGoogleRedirectPath(
  state: { owner: VerifiedGoogleOAuthState['owner']; returnTo?: string } | null | undefined,
  preEncodedQueryFragment: string
): string {
  if (state?.returnTo) {
    const separator = state.returnTo.includes('?') ? '&' : '?';
    return `${state.returnTo}${separator}${preEncodedQueryFragment}`;
  }

  const owner = state?.owner;
  if (owner?.type === 'org') {
    return `/organizations/${owner.id}/claw/settings?${preEncodedQueryFragment}`;
  }

  return `/claw/settings?${preEncodedQueryFragment}`;
}

/**
 * Append a key=value query param to the given path, URL-encoding both. Use
 * this when the value is raw / unencoded. For pre-encoded `key=value`
 * fragments, use `buildGoogleRedirectPath` instead.
 */
function appendQueryParam(path: string, key: string, value: string): string {
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

function sanitizeOAuthProviderError(
  error: string | null,
  errorDescription: string | null
): string | null {
  const source = errorDescription ?? error;
  if (!source) return null;
  const normalized = source.trim();
  if (!normalized) return null;

  if (!/^[A-Za-z0-9 _.:/-]{1,200}$/.test(normalized)) {
    return 'oauth_error';
  }

  return encodeURIComponent(normalized);
}

function sanitizeOAuthCode(code: string | null): string | null {
  return validOAuthCode(code ? code.trim() : null);
}

const SAFE_PROVIDER_ERROR_CODES = new Set([
  'invalid_request',
  'unauthorized_client',
  'access_denied',
  'unsupported_response_type',
  'invalid_scope',
  'server_error',
  'temporarily_unavailable',
  'interaction_required',
  'login_required',
  'account_selection_required',
  'consent_required',
  'invalid_request_uri',
  'invalid_request_object',
  'request_not_supported',
  'request_uri_not_supported',
  'registration_not_supported',
  'redirect_uri_mismatch',
]);

function sanitizeProviderErrorCodeForTelemetry(error: string | null): string | null {
  if (!error) return null;
  const trimmed = error.trim();
  return SAFE_PROVIDER_ERROR_CODES.has(trimmed) ? trimmed : null;
}

const SAFE_ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/;
const GOOGLE_OAUTH_CALLBACK_FAILED_EVENT = 'google_oauth_callback_failed';

function boundedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return SAFE_ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error';
}

function extractStackFrames(error: Error): string[] {
  const originalStack = error.stack;
  if (typeof originalStack !== 'string') return [];

  // V8 stack strings start with `Name: message` (or just `Name` when the
  // message is empty). The message may contain newlines and even lines shaped
  // like stack frames, so strip the known header verbatim before parsing
  // frames instead of matching frame-like lines anywhere in the stack.
  const headers: string[] = [];
  if (error.name) {
    headers.push(error.message ? `${error.name}: ${error.message}` : error.name);
    if (!error.message) headers.push(`${error.name}: `);
  }
  if (error.message) headers.push(error.message);

  const header = headers.find(candidate => originalStack.startsWith(candidate));
  if (!header) return [];

  const remainder = originalStack.slice(header.length);
  if (!remainder.startsWith('\n')) return [];

  return remainder
    .split('\n')
    .slice(1)
    .filter(line => /^\s+at\s/.test(line));
}

function buildSanitizedCallbackError(error: unknown, errorName: string): Error {
  const sanitizedError = new Error('Google OAuth callback failed');
  sanitizedError.name = errorName;

  if (error instanceof Error && typeof error.stack === 'string') {
    const frameLines = extractStackFrames(error);
    const header = `${errorName}: ${sanitizedError.message}`;
    sanitizedError.stack = frameLines.length > 0 ? `${header}\n${frameLines.join('\n')}` : header;
  }

  return sanitizedError;
}

function oauthSentryContext(searchParams: URLSearchParams): {
  hasCode: boolean;
  hasState: boolean;
  stateHash: string | null;
  error: string | null;
  hasErrorDescription: boolean;
} {
  const state = searchParams.get('state');
  return {
    hasCode: !!searchParams.get('code'),
    hasState: !!state,
    stateHash: oauthStateHash(state),
    error: sanitizeProviderErrorCodeForTelemetry(searchParams.get('error')),
    hasErrorDescription: !!searchParams.get('error_description'),
  };
}

/**
 * Google OAuth callback.
 *
 * Validates signed state, exchanges authorization code for tokens, and stores
 * encrypted token linkage in KiloClaw-owned OAuth storage.
 */
export async function GET(request: NextRequest) {
  try {
    const auth = await getUserFromAuth({
      adminOnly: false,
    });
    if (auth.authFailedResponse) {
      return NextResponse.redirect(new URL('/users/sign_in', APP_URL));
    }
    const { user } = auth;

    const searchParams = request.nextUrl.searchParams;
    const state = searchParams.get('state');
    const code = searchParams.get('code');
    const error = searchParams.get('error');
    const errorDescription = searchParams.get('error_description');

    const verifiedState = await verifyGoogleOAuthState(state);
    if (!verifiedState) {
      captureMessage('Google callback invalid or tampered state', {
        level: 'warning',
        tags: { endpoint: 'google/callback', source: 'google_oauth' },
        extra: oauthSentryContext(searchParams),
      });
      return NextResponse.redirect(new URL('/claw/settings?error=invalid_state', APP_URL));
    }

    if (verifiedState.userId !== user.id) {
      captureMessage('Google callback user mismatch (possible CSRF)', {
        level: 'warning',
        tags: { endpoint: 'google/callback', source: 'google_oauth' },
        extra: {
          stateUserId: verifiedState.userId,
          sessionUserId: user.id,
        },
      });

      return NextResponse.redirect(new URL('/claw/settings?error=unauthorized', APP_URL));
    }

    const scopeMismatch = signedOrganizationScopeMismatchResponse(
      auth,
      verifiedState.owner.type === 'org' ? verifiedState.owner.id : undefined
    );
    if (scopeMismatch) return scopeMismatch;

    if (verifiedState.owner.type === 'org') {
      await ensureMemberOrganizationAccess(user, verifiedState.owner.id);
      try {
        await assertOAuthOrganizationSso(
          buildInteractiveOrganizationSsoContext(auth),
          verifiedState.owner.id
        );
      } catch (error) {
        if (error instanceof OrganizationSsoRequiredError) {
          return NextResponse.redirect(
            new URL(buildGoogleRedirectPath(verifiedState, 'error=unauthorized'), APP_URL)
          );
        }
        throw error;
      }
    } else if (verifiedState.owner.id !== user.id) {
      return NextResponse.redirect(new URL('/claw/settings?error=unauthorized', APP_URL));
    }

    const oauthErrorCode = sanitizeOAuthProviderError(error, errorDescription);
    if (oauthErrorCode) {
      captureMessage('Google OAuth error', {
        level: 'warning',
        tags: { endpoint: 'google/callback', source: 'google_oauth' },
        extra: oauthSentryContext(searchParams),
      });

      return NextResponse.redirect(
        new URL(buildGoogleRedirectPath(verifiedState, `error=${oauthErrorCode}`), APP_URL)
      );
    }

    const oauthCode = sanitizeOAuthCode(code);
    if (!oauthCode) {
      captureMessage('Google callback missing code', {
        level: 'warning',
        tags: { endpoint: 'google/callback', source: 'google_oauth' },
        extra: oauthSentryContext(searchParams),
      });

      return NextResponse.redirect(
        new URL(buildGoogleRedirectPath(verifiedState, 'error=missing_code'), APP_URL)
      );
    }

    const instance = await getInstanceById(verifiedState.instanceId);
    if (!instance) {
      captureMessage('Google callback missing target instance', {
        level: 'warning',
        tags: { endpoint: 'google/callback', source: 'google_oauth' },
        extra: {
          instanceId: verifiedState.instanceId,
          owner: verifiedState.owner,
          userId: user.id,
        },
      });

      return NextResponse.redirect(
        new URL(buildGoogleRedirectPath(verifiedState, 'error=missing_instance'), APP_URL)
      );
    }

    const isUserOwnerMatch =
      verifiedState.owner.type === 'user' &&
      instance.userId === user.id &&
      instance.organizationId === null;

    const isOrgOwnerMatch =
      verifiedState.owner.type === 'org' && instance.organizationId === verifiedState.owner.id;

    if (!isUserOwnerMatch && !isOrgOwnerMatch) {
      captureMessage('Google callback owner/instance mismatch', {
        level: 'warning',
        tags: { endpoint: 'google/callback', source: 'google_oauth' },
        extra: {
          owner: verifiedState.owner,
          instanceId: instance.id,
          instanceUserId: instance.userId,
          instanceOrgId: instance.organizationId,
          userId: user.id,
        },
      });

      return NextResponse.redirect(new URL('/claw/settings?error=unauthorized', APP_URL));
    }

    if (verifiedState.owner.type === 'org') {
      await requireOrganizationKiloClawComputeEntitlement(verifiedState.owner.id);
    } else {
      await requireKiloClawAccess(user.id);
    }

    let oauthData;
    try {
      oauthData = await exchangeGoogleOAuthCode(oauthCode, verifiedState.capabilities);
    } catch (error) {
      if (error instanceof GoogleOAuthCapabilityScopesNotGrantedError) {
        return NextResponse.redirect(
          new URL(buildGoogleRedirectPath(verifiedState, 'error=missing_permissions'), APP_URL)
        );
      }
      throw error;
    }

    const persisted = await upsertKiloClawGoogleOAuthConnection({
      instanceId: verifiedState.instanceId,
      accountSubject: oauthData.googleSubject,
      accountEmail: oauthData.googleEmail,
      scopes: oauthData.grantedScopes,
      capabilities: verifiedState.capabilities,
      refreshToken: oauthData.refreshToken,
    });

    const kiloclawClient = new KiloClawInternalClient();
    await kiloclawClient.updateGoogleOAuthConnection(
      user.id,
      {
        googleOAuthConnection: {
          status: persisted.status,
          accountEmail: persisted.accountEmail,
          accountSubject: oauthData.googleSubject,
          scopes: persisted.scopes,
          capabilities: persisted.capabilities,
        },
      },
      verifiedState.instanceId
    );

    const successPath = verifiedState.returnTo
      ? appendQueryParam(verifiedState.returnTo, 'success', 'google_connected')
      : verifiedState.owner.type === 'org'
        ? `/organizations/${verifiedState.owner.id}/claw/settings?success=google_connected`
        : '/claw/settings?success=google_connected';

    return NextResponse.redirect(new URL(successPath, APP_URL));
  } catch (error) {
    const errorName = boundedErrorName(error);
    console.error(
      JSON.stringify({
        event: GOOGLE_OAUTH_CALLBACK_FAILED_EVENT,
        errorName,
      })
    );

    const state = request.nextUrl.searchParams.get('state');

    captureException(buildSanitizedCallbackError(error, errorName), {
      tags: {
        endpoint: 'google/callback',
        source: 'google_oauth',
      },
      extra: oauthSentryContext(request.nextUrl.searchParams),
    });

    return NextResponse.redirect(
      new URL(
        buildGoogleRedirectPath(await verifyGoogleOAuthState(state), 'error=connection_failed'),
        APP_URL
      )
    );
  }
}
