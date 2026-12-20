import 'server-only';

import type { NextRequest } from 'next/server';
import {
  clearAccountLinkingSession,
  isLinkingWebSession,
  peekAccountLinkingSession,
} from '@/lib/account-linking-session';
import { authAuditCode, authAuditRequestFromHeaders, recordAuthEvent } from '@/lib/auth/auth-audit';
import { isSignInMethodLinkAllowed } from '@/lib/auth/sign-in-method-change';
import {
  observeUtsAuthMethod,
  recordAcceptedUtsAccountImport,
} from '@/lib/auth/uts-account-import';
import { findUserIdByAuthProvider, linkAccountToExistingUser } from '@/lib/user';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { isBlockedTLD } from '@kilocode/web-shared/lib/user/domain-gates';
import {
  createOpenAiChatGptConnectionSealingKey,
  OpenAiChatGptAuthorizationError,
  openAiChatGptPersonalOwner,
  openAiChatGptSharedServicesOwner,
  type OpenAiChatGptOwner,
  type OpenAiChatGptSealingKey,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import type { AuthErrorType } from '@kilocode/web-shared/lib/auth/constants';
import {
  isOpenAiTokenSharingGrant,
  OPENAI_REDIRECT_URI,
} from '@kilocode/web-shared/lib/auth/openai/config';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  consumeOpenAiConnectIntent,
  readBrowserAuthority,
  readBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import {
  assertOpenAiOrganizationConnectAuthorized,
  buildOpenAiAccountInfo,
  persistOpenAiChatGptConnection,
  probeAndMarkOpenAiChatGptEligibility,
  saveOpenAiChatGptConnectionInCallback,
} from './chatgpt-connection';
import { invalidateOpenAiChatGptEligibilityCache } from '@kilocode/web-shared/lib/ai-gateway/connection-eligibility-cache';
import {
  clearStandaloneOpenAiConnectCookie,
  constantTimeStringEqual,
  exchangeOpenAiConnectCode,
  openAiConnectCorrelationKey,
  readStandaloneOpenAiConnectCookie,
  standaloneOpenAiConnectFactsSchema,
  type OpenAiConnectExchangeResult,
} from './connect-oauth';

const ROUTE = '/auth/openai/callback';
const DEFAULT_ERROR_CODE = 'OAuthCallback';
const SAFE_ERROR_CODE = /^[A-Za-z0-9_-]{1,64}$/;
const warnInSentry = sentryLogger('user.server', 'warning');

function redirectWithClearedCookie(
  request: NextRequest,
  destinationPath: string,
  secure: boolean,
  errorCode?: string
): Response {
  const url = new URL(destinationPath, request.nextUrl.origin);
  if (errorCode !== undefined) {
    const safeCode = SAFE_ERROR_CODE.test(errorCode) ? errorCode : DEFAULT_ERROR_CODE;
    url.searchParams.set('openai_error', safeCode);
  }
  const headers = new Headers({
    Location: url.toString(),
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  headers.append('Set-Cookie', clearStandaloneOpenAiConnectCookie(secure));
  return new Response(null, { status: 302, headers });
}

async function auditConnectFailure(
  request: NextRequest,
  reason: string,
  userId?: string | null,
  email?: string | null
): Promise<void> {
  await recordAuthEvent(authAuditRequestFromHeaders(request.headers, ROUTE), {
    action: 'auth.sign_in_method.link',
    method: 'openai',
    outcome: 'failure',
    failureReason: authAuditCode(reason) ?? reason,
    ...(userId ? { userId } : {}),
    ...(email ? { email } : {}),
  }).catch(() => undefined);
}

/**
 * Completes a standalone delegated ChatGPT BYOK OAuth callback without NextAuth.
 *
 * Verifies the state-binder cookie, browser authority generation, single-use
 * server continuation, `account-linking-session` cookie, live browser session,
 * OIDC RS256 ID token + nonce, and atomic `consumeOpenAiConnectIntent` claim
 * before writing `user_auth_provider` and `openai_chatgpt_connections`.
 */
export async function handleStandaloneOpenAiConnectCallback(
  request: NextRequest,
  secure: boolean
): Promise<Response> {
  let returnPath = '/byok';
  try {
    return await handleStandaloneOpenAiConnectCallbackInner(request, secure, resolved => {
      returnPath = resolved;
    });
  } catch {
    warnInSentry('Scoped ChatGPT callback failed');
    await auditConnectFailure(request, 'unexpected_error');
    return redirectWithClearedCookie(request, returnPath, secure, DEFAULT_ERROR_CODE);
  }
}

async function handleStandaloneOpenAiConnectCallbackInner(
  request: NextRequest,
  secure: boolean,
  setReturnPath: (path: string) => void
): Promise<Response> {
  const cookieHeader = request.headers.get('cookie');
  const cookieState = readStandaloneOpenAiConnectCookie(cookieHeader, secure);
  const queryState = request.nextUrl.searchParams.get('state');
  const fallbackReturnPath = '/byok';

  if (
    cookieState === null ||
    queryState === null ||
    !constantTimeStringEqual(cookieState, queryState)
  ) {
    await auditConnectFailure(request, 'invalid_state');
    return redirectWithClearedCookie(request, fallbackReturnPath, secure, DEFAULT_ERROR_CODE);
  }

  const selected = await readBrowserAuthority(cookieHeader, secure);
  if (selected.kind !== 'initial' && selected.kind !== 'current') {
    await auditConnectFailure(request, 'browser_authority_unavailable');
    return redirectWithClearedCookie(request, fallbackReturnPath, secure, 'LINKING-FAILED');
  }
  const { authority } = selected;

  const correlationKey = openAiConnectCorrelationKey(cookieState);
  const continuation = await readBrowserContinuation(correlationKey, 'oauth_start');
  const parsedFacts = standaloneOpenAiConnectFactsSchema.safeParse(continuation?.facts);
  if (
    continuation === undefined ||
    continuation.binding_hash !== authority.binding_hash ||
    continuation.generation !== authority.generation ||
    !parsedFacts.success
  ) {
    await auditConnectFailure(request, 'invalid_state');
    return redirectWithClearedCookie(request, fallbackReturnPath, secure, DEFAULT_ERROR_CODE);
  }

  const { codeVerifier, nonce, redirectUri, returnPath, openAiLink } = parsedFacts.data;
  setReturnPath(returnPath);

  const providerError = request.nextUrl.searchParams.get('error');
  if (providerError !== null) {
    await auditConnectFailure(request, 'provider_error', continuation.user_id);
    return redirectWithClearedCookie(request, returnPath, secure, providerError);
  }

  const code = request.nextUrl.searchParams.get('code');
  if (!code) {
    await auditConnectFailure(request, 'oauth_callback_error', continuation.user_id);
    return redirectWithClearedCookie(request, returnPath, secure, DEFAULT_ERROR_CODE);
  }

  const pending = await peekAccountLinkingSession();
  if (
    pending === null ||
    pending.fingerprint !== openAiLink.fingerprint ||
    pending.session.targetProvider !== 'openai' ||
    pending.session.openAiIntent !== 'connect' ||
    pending.session.openAiIntentId !== openAiLink.intentId ||
    continuation.user_id !== pending.session.existingUserId
  ) {
    await auditConnectFailure(request, 'LINKING-FAILED', continuation.user_id);
    return redirectWithClearedCookie(request, returnPath, secure, 'LINKING-FAILED');
  }

  const { session } = pending;
  const linkTarget = await findUserById(session.existingUserId);
  if (!linkTarget) {
    await auditConnectFailure(request, 'LINKING-FAILED', session.existingUserId);
    return redirectWithClearedCookie(request, returnPath, secure, 'LINKING-FAILED');
  }
  if (!(await isSignInMethodLinkAllowed(linkTarget, 'openai'))) {
    await auditConnectFailure(
      request,
      'SIGN-IN-METHOD-SSO-REQUIRED',
      session.existingUserId,
      linkTarget.google_user_email
    );
    return redirectWithClearedCookie(request, returnPath, secure, 'SIGN-IN-METHOD-SSO-REQUIRED');
  }

  const sessionRead =
    authority.state === 'initial'
      ? await getUserFromSessionForCredentialIssuance({ includeVerifiedExpiry: true })
      : await getUserFromSessionForCredentialIssuance();
  const principal = sessionRead.user;
  if (
    !principal ||
    principal.id !== session.existingUserId ||
    !isLinkingWebSession(session, sessionRead.webSessionId)
  ) {
    await auditConnectFailure(
      request,
      'LINKING-FAILED',
      session.existingUserId,
      linkTarget.google_user_email
    );
    return redirectWithClearedCookie(request, returnPath, secure, 'LINKING-FAILED');
  }
  if (isBlockedAccount(principal)) {
    await auditConnectFailure(
      request,
      'BLOCKED',
      session.existingUserId,
      linkTarget.google_user_email
    );
    return redirectWithClearedCookie(request, returnPath, secure, 'BLOCKED');
  }

  if (session.organizationId) {
    const allowed = await ensureMemberOrganizationAccess(
      principal,
      session.organizationId,
      session.chatGptScope === 'shared_services' ? ['owner', 'admin'] : undefined
    ).catch(() => null);
    if (allowed === null) {
      await auditConnectFailure(
        request,
        'LINKING-FAILED',
        session.existingUserId,
        linkTarget.google_user_email
      );
      return redirectWithClearedCookie(request, returnPath, secure, 'LINKING-FAILED');
    }
  }

  let exchanged: OpenAiConnectExchangeResult;
  try {
    exchanged = await exchangeOpenAiConnectCode({
      code,
      codeVerifier,
      expectedNonce: nonce,
      redirectUri: redirectUri ?? OPENAI_REDIRECT_URI,
    });
  } catch {
    await auditConnectFailure(
      request,
      'oauth_callback_error',
      session.existingUserId,
      linkTarget.google_user_email
    );
    return redirectWithClearedCookie(request, returnPath, secure, DEFAULT_ERROR_CODE);
  }

  const { grant, profile, rawClaims } = exchanged;
  const accountInfo = buildOpenAiAccountInfo(profile);

  if (await isEmailBlacklisted(accountInfo.google_user_email)) {
    await auditConnectFailure(
      request,
      'BLOCKED',
      session.existingUserId,
      linkTarget.google_user_email
    );
    return redirectWithClearedCookie(request, returnPath, secure, 'BLOCKED');
  }
  const existingProviderOwnerId = await findUserIdByAuthProvider(
    'openai',
    accountInfo.provider_account_id
  );
  if (!existingProviderOwnerId && (await isBlockedTLD(accountInfo.google_user_email))) {
    await auditConnectFailure(
      request,
      'BLOCKED',
      session.existingUserId,
      linkTarget.google_user_email
    );
    return redirectWithClearedCookie(request, returnPath, secure, 'BLOCKED');
  }

  const claimed = await consumeOpenAiConnectIntent(
    correlationKey,
    authority,
    openAiLink.intentId,
    session.existingUserId,
    {
      webSessionPepper: sessionRead.webSessionPepper ?? null,
      ...(sessionRead.verifiedExpiresAt
        ? { verifiedExpiresAt: sessionRead.verifiedExpiresAt }
        : {}),
    }
  );
  if (!claimed) {
    await auditConnectFailure(
      request,
      'LINKING-FAILED',
      session.existingUserId,
      linkTarget.google_user_email
    );
    return redirectWithClearedCookie(request, returnPath, secure, 'LINKING-FAILED');
  }

  await clearAccountLinkingSession();

  const orgOwner: {
    userId: string;
    organizationId: string;
    requiredRoles: readonly ('owner' | 'admin')[] | undefined;
    owner: OpenAiChatGptOwner;
  } | null = session.organizationId
    ? {
        userId: session.existingUserId,
        organizationId: session.organizationId,
        requiredRoles:
          session.chatGptScope === 'shared_services' ? (['owner', 'admin'] as const) : undefined,
        owner:
          session.chatGptScope === 'shared_services'
            ? openAiChatGptSharedServicesOwner(session.organizationId)
            : { kiloUserId: session.existingUserId, organizationId: session.organizationId },
      }
    : null;

  let savedOrganizationConnection: {
    owner: OpenAiChatGptOwner;
    accessToken: string;
    credentialKeyId: string;
  } | null = null;
  let preparedOrgSealingKey: OpenAiChatGptSealingKey | undefined;

  const linkTxHooks = orgOwner
    ? {
        beforeTx: async () => {
          if (isOpenAiTokenSharingGrant(grant)) {
            preparedOrgSealingKey = await createOpenAiChatGptConnectionSealingKey(
              orgOwner.owner,
              orgOwner.userId
            );
          }
        },
        assertAuthorized: (tx: DrizzleTransaction) =>
          assertOpenAiOrganizationConnectAuthorized(
            tx,
            orgOwner.userId,
            orgOwner.organizationId,
            orgOwner.requiredRoles,
            accountInfo.provider_account_id,
            { userAlreadyLocked: true }
          ),
        afterLinkInTx: async (tx: DrizzleTransaction) => {
          savedOrganizationConnection = await saveOpenAiChatGptConnectionInCallback(
            orgOwner.userId,
            grant,
            rawClaims,
            orgOwner.owner,
            {
              providerAccountId: accountInfo.provider_account_id,
              executor: tx,
              sealingKey: preparedOrgSealingKey,
              skipAssertAuthorized: true,
            }
          );
        },
      }
    : undefined;

  let result;
  try {
    result = linkTxHooks
      ? await linkAccountToExistingUser(session.existingUserId, accountInfo, linkTxHooks)
      : await linkAccountToExistingUser(session.existingUserId, accountInfo);
  } catch (error) {
    if (orgOwner) {
      if (!(error instanceof OpenAiChatGptAuthorizationError)) {
        warnInSentry('Scoped ChatGPT connection could not be persisted');
      }
      if (savedOrganizationConnection !== null) invalidateOpenAiChatGptEligibilityCache();
      await auditConnectFailure(
        request,
        'LINKING-FAILED',
        session.existingUserId,
        linkTarget.google_user_email
      );
      return redirectWithClearedCookie(request, returnPath, secure, 'LINKING-FAILED');
    }
    throw error;
  }
  if (savedOrganizationConnection !== null) invalidateOpenAiChatGptEligibilityCache();

  if (!result.success) {
    const errorCode: AuthErrorType = result.error;
    await auditConnectFailure(
      request,
      errorCode,
      session.existingUserId,
      linkTarget.google_user_email
    );
    return redirectWithClearedCookie(request, returnPath, secure, errorCode);
  }

  if (isBlockedAccount(result.user)) {
    await auditConnectFailure(request, 'BLOCKED', result.user.id, result.user.google_user_email);
    return redirectWithClearedCookie(request, returnPath, secure, 'BLOCKED');
  }

  if (savedOrganizationConnection !== null) {
    try {
      await probeAndMarkOpenAiChatGptEligibility(savedOrganizationConnection);
    } catch {
      warnInSentry('Scoped ChatGPT connection eligibility probe failed');
    }
  } else if (grant.access_token) {
    // Covers both personal connects and organization no-op relinks (when the user already had the
    // same OpenAI identity linked, linkAuthProviderToUser returns early before txHooks run).
    // persistOpenAiChatGptConnection re-runs locked assertOpenAiOrganizationConnectAuthorized.
    const fallbackOwner = orgOwner ? orgOwner.owner : openAiChatGptPersonalOwner(result.user.id);
    try {
      await persistOpenAiChatGptConnection(
        result.user.id,
        grant,
        rawClaims,
        fallbackOwner,
        accountInfo.provider_account_id
      );
    } catch (error) {
      if (error instanceof OpenAiChatGptAuthorizationError) {
        await auditConnectFailure(
          request,
          'LINKING-FAILED',
          result.user.id,
          result.user.google_user_email
        );
        return redirectWithClearedCookie(request, returnPath, secure, 'LINKING-FAILED');
      }
      throw error;
    }
  }

  const environment = utsBrowserSessionServingEnvironment();
  const observedAt = new Date().toISOString();
  await recordAcceptedUtsAccountImport(result.user.id, accountInfo, () =>
    observeUtsAuthMethod(
      accountInfo,
      {
        type: 'oauth',
        provider: 'openai',
        providerAccountId: profile.id,
      },
      rawClaims,
      async () => [],
      { observedAt, ...(environment ? { sourceEnvironment: environment } : {}) }
    )
  );

  return redirectWithClearedCookie(request, returnPath, secure);
}
