import 'server-only';

import type { NextRequest } from 'next/server';
import {
  PENDING_LINK_FAILURES,
  SIGN_IN_METHOD_SSO_REQUIRED_ERROR,
} from '@kilocode/app-shared/auth';
import {
  clearAccountLinkingSession,
  isLinkingWebSession,
  peekAccountLinkingSession,
} from '@/lib/account-linking-session';
import { authAuditCode, authAuditRequestFromHeaders, recordAuthEvent } from '@/lib/auth/auth-audit';
import { authorizeSignInMethodChange } from '@/lib/auth/sign-in-method-change';
import {
  observeUtsAuthMethod,
  recordAcceptedUtsAccountImport,
} from '@/lib/auth/uts-account-import';
import { findUserIdByAuthProvider, linkAccountToExistingUser } from '@/lib/user';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { isBlockedTLD } from '@kilocode/web-shared/lib/user/domain-gates';
import {
  createOpenAiChatGptConnectionSealingKey,
  OpenAiChatGptAuthorizationError,
  type OpenAiChatGptOwner,
  type OpenAiChatGptSealingKey,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import type { AuthErrorType } from '@kilocode/web-shared/lib/auth/constants';
import { UTS_OPENAI_WEB_CONNECT_CALLBACK_PATH } from '@kilocode/uts-contracts';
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
  openAiChatGptConnectOwner,
  openAiChatGptConnectRequiredRoles,
  persistOpenAiChatGptConnection,
  probeAndMarkOpenAiChatGptEligibility,
  saveOpenAiChatGptConnectionInCallback,
} from './chatgpt-connection';
import {
  openAiChatGptByokPath,
  openAiChatGptConnectErrorUrl,
  type OpenAiChatGptErrorScope,
} from './connect';
import {
  clearStandaloneOpenAiConnectCookie,
  exchangeOpenAiConnectCode,
  findStandaloneOpenAiConnectCookie,
  OpenAiConnectOAuthError,
  openAiConnectCorrelationKey,
  standaloneOpenAiConnectFactsSchema,
  type OpenAiConnectExchangeResult,
} from './connect-oauth';

const ROUTE = UTS_OPENAI_WEB_CONNECT_CALLBACK_PATH;
const DEFAULT_ERROR_CODE = 'OAuthCallback';
const SAFE_ERROR_CODE = /^[A-Za-z0-9_-]{1,64}$/;
const warnInSentry = sentryLogger('user.server', 'warning');

function redirectWithClearedCookie(
  request: NextRequest,
  destinationPath: string,
  secure: boolean,
  errorCode?: string,
  scope?: OpenAiChatGptErrorScope,
  clearedCookieName?: string | null
): Response {
  const safeCode =
    errorCode === undefined
      ? undefined
      : SAFE_ERROR_CODE.test(errorCode)
        ? errorCode
        : DEFAULT_ERROR_CODE;
  const url = new URL(
    safeCode === undefined
      ? destinationPath
      : openAiChatGptConnectErrorUrl(destinationPath, safeCode, scope),
    APP_URL
  );
  const headers = new Headers({
    Location: url.toString(),
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  if (clearedCookieName) {
    headers.append('Set-Cookie', clearStandaloneOpenAiConnectCookie(secure, clearedCookieName));
  }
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
  let returnPath = openAiChatGptByokPath(undefined);
  let scope: OpenAiChatGptErrorScope | undefined;
  let clearedCookieName: string | null = null;
  try {
    return await handleStandaloneOpenAiConnectCallbackInner(
      request,
      secure,
      (resolved, resolvedScope) => {
        returnPath = resolved;
        if (resolvedScope) scope = resolvedScope;
      },
      cookieName => {
        clearedCookieName = cookieName;
      }
    );
  } catch {
    warnInSentry('Scoped ChatGPT callback failed');
    await auditConnectFailure(request, 'unexpected_error');
    return redirectWithClearedCookie(
      request,
      returnPath,
      secure,
      DEFAULT_ERROR_CODE,
      scope,
      clearedCookieName
    );
  }
}

async function handleStandaloneOpenAiConnectCallbackInner(
  request: NextRequest,
  secure: boolean,
  setReturnPath: (path: string, scope?: OpenAiChatGptErrorScope) => void,
  setClearedCookieName: (cookieName: string) => void
): Promise<Response> {
  const cookieHeader = request.headers.get('cookie');
  const queryState = request.nextUrl.searchParams.get('state');
  const matchedCookie = findStandaloneOpenAiConnectCookie(cookieHeader, secure, queryState);
  const fallbackReturnPath = openAiChatGptByokPath(undefined);
  const LINKING_FAILED = PENDING_LINK_FAILURES.linkingFailed;
  const linkingFailedResponse = (path: string, errorScope?: OpenAiChatGptErrorScope) =>
    redirectWithClearedCookie(
      request,
      path,
      secure,
      LINKING_FAILED,
      errorScope,
      matchedCookie?.cookieName
    );

  if (matchedCookie === null) {
    await auditConnectFailure(request, 'invalid_state');
    return redirectWithClearedCookie(request, fallbackReturnPath, secure, DEFAULT_ERROR_CODE);
  }
  setClearedCookieName(matchedCookie.cookieName);
  const cookieState = matchedCookie.state;

  const selected = await readBrowserAuthority(cookieHeader, secure);
  if (selected.kind !== 'initial' && selected.kind !== 'current') {
    await auditConnectFailure(request, 'browser_authority_unavailable');
    return linkingFailedResponse(fallbackReturnPath);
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
    return redirectWithClearedCookie(
      request,
      fallbackReturnPath,
      secure,
      DEFAULT_ERROR_CODE,
      undefined,
      matchedCookie.cookieName
    );
  }

  const { codeVerifier, nonce, redirectUri, returnPath, openAiLink } = parsedFacts.data;
  const pending = await peekAccountLinkingSession();
  // The linking cookie may have been overwritten by another flow since this
  // connect started. Only trust its scope once it still names this intent.
  const verifiedPending =
    pending !== null &&
    pending.fingerprint === openAiLink.fingerprint &&
    pending.session.targetProvider === 'openai' &&
    pending.session.openAiIntent === 'connect' &&
    pending.session.openAiIntentId === openAiLink.intentId &&
    continuation.user_id === pending.session.existingUserId
      ? pending
      : null;
  const scope = verifiedPending?.session.chatGptScope;
  setReturnPath(returnPath, scope);
  const linkingFailure = async (userId?: string | null, email?: string | null) => {
    await auditConnectFailure(request, LINKING_FAILED, userId, email);
    return linkingFailedResponse(returnPath, scope);
  };
  const blockedFailure = async (userId: string, email: string) => {
    await auditConnectFailure(request, 'BLOCKED', userId, email);
    return redirectWithClearedCookie(
      request,
      returnPath,
      secure,
      'BLOCKED',
      scope,
      matchedCookie.cookieName
    );
  };

  const providerError = request.nextUrl.searchParams.get('error');
  if (providerError !== null) {
    await auditConnectFailure(request, 'provider_error', continuation.user_id);
    return redirectWithClearedCookie(
      request,
      returnPath,
      secure,
      providerError,
      scope,
      matchedCookie.cookieName
    );
  }

  const code = request.nextUrl.searchParams.get('code');
  if (!code) {
    await auditConnectFailure(request, 'oauth_callback_error', continuation.user_id);
    return redirectWithClearedCookie(
      request,
      returnPath,
      secure,
      DEFAULT_ERROR_CODE,
      scope,
      matchedCookie.cookieName
    );
  }

  if (verifiedPending === null) {
    return linkingFailure(continuation.user_id);
  }

  const { session } = verifiedPending;
  const linkTarget = await findUserById(session.existingUserId);
  if (!linkTarget) {
    return linkingFailure(session.existingUserId);
  }
  const { refusal: policyRefusal, ssoAuthority } = await authorizeSignInMethodChange({
    user: linkTarget,
    change: 'link',
    provider: 'openai',
  });
  if (policyRefusal) {
    await auditConnectFailure(
      request,
      SIGN_IN_METHOD_SSO_REQUIRED_ERROR,
      session.existingUserId,
      linkTarget.google_user_email
    );
    return redirectWithClearedCookie(
      request,
      returnPath,
      secure,
      SIGN_IN_METHOD_SSO_REQUIRED_ERROR,
      scope,
      matchedCookie.cookieName
    );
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
    return linkingFailure(session.existingUserId, linkTarget.google_user_email);
  }
  if (isBlockedAccount(principal)) {
    return blockedFailure(session.existingUserId, linkTarget.google_user_email);
  }

  if (session.organizationId) {
    const allowed = await ensureMemberOrganizationAccess(
      principal,
      session.organizationId,
      openAiChatGptConnectRequiredRoles(session.chatGptScope)
    ).catch(() => null);
    if (allowed === null) {
      return linkingFailure(session.existingUserId, linkTarget.google_user_email);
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
  } catch (error) {
    const errorCode = error instanceof OpenAiConnectOAuthError ? error.code : DEFAULT_ERROR_CODE;
    await auditConnectFailure(
      request,
      'oauth_callback_error',
      session.existingUserId,
      linkTarget.google_user_email
    );
    return redirectWithClearedCookie(
      request,
      returnPath,
      secure,
      errorCode,
      scope,
      matchedCookie.cookieName
    );
  }

  const { grant, profile, rawClaims } = exchanged;
  const accountInfo = buildOpenAiAccountInfo(profile);

  if (await isEmailBlacklisted(accountInfo.google_user_email)) {
    return blockedFailure(session.existingUserId, linkTarget.google_user_email);
  }
  const existingProviderOwnerId = await findUserIdByAuthProvider(
    'openai',
    accountInfo.provider_account_id
  );
  if (!existingProviderOwnerId && (await isBlockedTLD(accountInfo.google_user_email))) {
    return blockedFailure(session.existingUserId, linkTarget.google_user_email);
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
    return linkingFailure(session.existingUserId, linkTarget.google_user_email);
  }

  await clearAccountLinkingSession();

  const orgOwner: {
    userId: string;
    organizationId: string;
    requiredRoles: ReturnType<typeof openAiChatGptConnectRequiredRoles>;
    owner: OpenAiChatGptOwner;
  } | null = session.organizationId
    ? {
        userId: session.existingUserId,
        organizationId: session.organizationId,
        requiredRoles: openAiChatGptConnectRequiredRoles(session.chatGptScope),
        owner: openAiChatGptConnectOwner({
          kiloUserId: session.existingUserId,
          organizationId: session.organizationId,
          chatGptScope: session.chatGptScope,
        }),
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
      ? await linkAccountToExistingUser(session.existingUserId, accountInfo, linkTxHooks, {
          ssoAuthority,
        })
      : await linkAccountToExistingUser(session.existingUserId, accountInfo, undefined, {
          ssoAuthority,
        });
  } catch (error) {
    if (orgOwner) {
      if (!(error instanceof OpenAiChatGptAuthorizationError)) {
        warnInSentry('Scoped ChatGPT connection could not be persisted');
      }
      return linkingFailure(session.existingUserId, linkTarget.google_user_email);
    }
    throw error;
  }

  if (!result.success) {
    const errorCode: AuthErrorType = result.error;
    await auditConnectFailure(
      request,
      errorCode,
      session.existingUserId,
      linkTarget.google_user_email
    );
    return redirectWithClearedCookie(
      request,
      returnPath,
      secure,
      errorCode,
      scope,
      matchedCookie.cookieName
    );
  }

  if (isBlockedAccount(result.user)) {
    return blockedFailure(result.user.id, result.user.google_user_email);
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
    const fallbackOwner =
      orgOwner?.owner ?? openAiChatGptConnectOwner({ kiloUserId: result.user.id });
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
        return linkingFailure(result.user.id, result.user.google_user_email);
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

  return redirectWithClearedCookie(
    request,
    returnPath,
    secure,
    undefined,
    undefined,
    matchedCookie.cookieName
  );
}
