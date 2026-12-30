import type { NextRequest } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';
import { isLinkingWebSession, peekAccountLinkingSession } from '@/lib/account-linking-session';
import { isSecureBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { browserSessionResponse } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  browserReservationIsLive,
  readBrowserAuthority,
  readOpenAiConnectIntent,
  storeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { openAiChatGptByokPath } from '@/lib/auth/openai/connect';
import {
  buildOpenAiConnectAuthorization,
  openAiConnectCorrelationKey,
  setStandaloneOpenAiConnectCookie,
  STANDALONE_OPENAI_CONNECT_LIFETIME_SECONDS,
  type OpenAiConnectAuthorization,
  type StandaloneOpenAiConnectFacts,
} from '@/lib/auth/openai/connect-oauth';

const ROUTE = '/api/auth/openai/connect/start';

type StartOperation = 'build_authorization' | 'store_continuation';

const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

function sanitizedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error';
}

/** One structured line per unexpected start exception: bounded operation and error name only. */
function reportStartError(operation: StartOperation, error: unknown): void {
  const errorName = sanitizedErrorName(error);
  console.error(
    JSON.stringify({
      event: 'openai.connect.start.error',
      route: ROUTE,
      operation,
      errorName,
    })
  );
  const reported = new Error(`OpenAI connect start failed during ${operation}`);
  reported.name = errorName;
  captureException(reported, { tags: { route: ROUTE, operation } });
}

/**
 * Starts a standalone PKCE/OIDC authorization flow for delegated ChatGPT BYOK
 * connections (personal or organization), without NextAuth.
 *
 * Requires an active `account-linking-session` cookie minted by
 * `user.linkAuthProvider` with `targetProvider === 'openai'` and
 * `openAiIntent === 'connect'`, bound to the live browser session and its
 * current `web_browser_authority` generation.
 */
export async function POST(request: NextRequest): Promise<Response> {
  if (!isSameOriginSubmission(request) || request.headers.has('authorization')) {
    return browserSessionResponse({ status: 403, json: { error: 'FORBIDDEN' } });
  }

  const pending = await peekAccountLinkingSession();
  if (
    pending === null ||
    pending.session.targetProvider !== 'openai' ||
    pending.session.openAiIntent !== 'connect' ||
    pending.session.openAiIntentId === undefined
  ) {
    return browserSessionResponse({ status: 403, json: { error: 'LINKING_SESSION_REQUIRED' } });
  }

  const { session, fingerprint } = pending;
  const intentId = session.openAiIntentId;
  if (intentId === undefined) {
    return browserSessionResponse({ status: 403, json: { error: 'LINKING_SESSION_REQUIRED' } });
  }
  const secure = isSecureBrowserAuthority();
  const cookieHeader = request.headers.get('cookie');
  const selected = await readBrowserAuthority(cookieHeader, secure);

  const principal = await getUserFromSessionForCredentialIssuance({
    requestHeaders: request.headers,
    authorityRead: selected,
  });
  if (
    !principal.user ||
    principal.user.id !== session.existingUserId ||
    isBlockedAccount(principal.user) ||
    !isLinkingWebSession(session, principal.webSessionId)
  ) {
    return browserSessionResponse({ status: 403, json: { error: 'SESSION_MISMATCH' } });
  }

  if (
    selected.kind !== 'initial' &&
    !(selected.kind === 'current' && selected.authority.user_id === session.existingUserId)
  ) {
    return browserSessionResponse({
      status: 503,
      json: { error: 'BROWSER_AUTHORITY_UNAVAILABLE' },
    });
  }
  const { authority } = selected;
  if (browserReservationIsLive(authority)) {
    return browserSessionResponse({ status: 503, json: { error: 'BROWSER_AUTHORITY_BUSY' } });
  }

  const intent = await readOpenAiConnectIntent(intentId);
  if (
    intent?.user_id !== session.existingUserId ||
    intent.binding_hash !== authority.binding_hash ||
    intent.generation !== authority.generation
  ) {
    return browserSessionResponse({ status: 403, json: { error: 'INTENT_MISMATCH' } });
  }

  let authorization: OpenAiConnectAuthorization;
  try {
    authorization = await buildOpenAiConnectAuthorization();
  } catch (error) {
    reportStartError('build_authorization', error);
    return browserSessionResponse({ status: 503, json: { error: 'OPENAI_UNAVAILABLE' } });
  }

  const returnPath = openAiChatGptByokPath(session.organizationId);
  const facts: StandaloneOpenAiConnectFacts = {
    standaloneConnect: true,
    codeVerifier: authorization.codeVerifier,
    nonce: authorization.nonce,
    redirectUri: authorization.redirectUri,
    returnPath,
    openAiLink: {
      kind: 'connect',
      fingerprint,
      intentId,
    },
  };

  let stored = false;
  try {
    stored = await storeBrowserContinuation(
      openAiConnectCorrelationKey(authorization.state),
      authority,
      {
        kind: 'oauth_start',
        user_id: session.existingUserId,
        facts,
      },
      STANDALONE_OPENAI_CONNECT_LIFETIME_SECONDS
    );
  } catch (error) {
    reportStartError('store_continuation', error);
    stored = false;
  }
  if (!stored) {
    return browserSessionResponse({ status: 503, json: { error: 'START_UNAVAILABLE' } });
  }

  return browserSessionResponse({
    status: 200,
    json: { url: authorization.url },
    setCookies: [setStandaloneOpenAiConnectCookie(authorization.state, secure)],
  });
}
