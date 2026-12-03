import { nextAuthHttpHandler } from '@/lib/user/next-auth-options';
import { withWebSignInDevice } from '@/lib/auth/web-sign-in-device';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { authAuditRequestFromHeaders, recordAuthEvent } from '@/lib/auth/auth-audit';
import {
  hasScopedOAuthAttempt,
  legacyOAuthAttemptOptions,
  withLegacyBrowserAttempt,
} from '@/lib/auth/legacy-browser-attempt';
import { legacyBrowserReturnPath } from '@/lib/auth/legacy-browser-attempt';
import { guidedLegacyIntent } from '@/lib/auth/guided-migration-config';
import { allow_fake_login } from '@kilocode/web-shared/lib/constants';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import {
  browserSessionResponse,
  nextAuthSessionCookieWrite,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  hasBrowserBinding,
  hasScopedBrowserAuthority,
  readBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  browserSessionCookieNames,
  cookieValues,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { NextRequest, NextResponse } from 'next/server';

// GitHub recently started appending `&iss=https://github.com/login/oauth` to
// their OAuth callback URL (per RFC 9207). NextAuth v4's openid-client sees
// the `iss` param and tries to validate it, but GithubProvider has no issuer
// configured (it's plain OAuth, not OIDC), causing the error: "issuer must be
// configured on the issuer". Stripping the param before NextAuth processes it
// fixes the issue without reducing security — we already validate `state`.
function stripGitHubIssParam(request: NextRequest): NextRequest {
  const url = request.nextUrl.clone();
  if (url.pathname.includes('/callback/github') && url.searchParams.has('iss')) {
    url.searchParams.delete('iss');
    return new NextRequest(url, request);
  }
  return request;
}

/**
 * NextAuth's `/api/auth/session` answer (`{}` without a session) where UTS browser sessions are
 * on, for a page still running NextAuth's client. It never re-signs the NextAuth cookie (no legacy
 * renewal), and it reports the server-decided session, so a browser held by a UTS session never
 * sees a NextAuth session of another account here. An update (POST) changes nothing.
 */
async function nonRenewingSession(): Promise<Response> {
  const state = await getBrowserSessionState();
  const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
  if (state.status === 'unavailable') {
    if (state.retryAfterSeconds !== null) headers['Retry-After'] = String(state.retryAfterSeconds);
    return NextResponse.json({}, { status: 503, headers });
  }
  return NextResponse.json(
    state.status === 'signed_in'
      ? { status: 'signed_in', family: state.family, expires: state.expires }
      : {},
    { headers }
  );
}

/**
 * Where UTS browser sessions are on, a NextAuth sign-in replaces a UTS session cookie that no
 * longer admits the browser (ended, unbound or refused), as a UTS sign-in retires NextAuth's
 * cookies. Left in place, that cookie keeps outranking the new session: every page answers as
 * signed out, and the next session check expires the new cookie too. Only a response that issues
 * a NextAuth session does this, so a failed or forged callback ends nothing; a UTS session that
 * still admits the browser keeps answering for it and stays. A cookie with no well-formed handle
 * names nothing UTS could end and is cleared without a call; any other is ended at UTS first, even
 * one UTS already reads as invalid, since only another end asks UTS to publish an end it committed
 * without publishing. Until UTS confirms that end, or while the UTS session cannot be checked,
 * no cookies are written and the sign-in answers 503 with `Retry-After` when known.
 */
async function replacingStaleUtsSession(
  request: NextRequest,
  response: Response
): Promise<Response> {
  const bff = await import('@kilocode/web-shared/lib/uts-bff/browser-session');
  const setCookies = response.headers.getSetCookie();
  if (!setCookies.some(value => bff.nextAuthSessionCookieWrite(value) === 'issue')) {
    return response;
  }
  let setup: BrowserSessionSetup | null;
  try {
    setup = bff.browserSessionSetup();
  } catch {
    setup = null;
  }
  if (setup === null) {
    return bff.browserSessionResponse({
      status: 503,
      text: 'The sign-in could not be confirmed. Try again in a moment.',
    });
  }
  const state = await getBrowserSessionState();
  if (state.status === 'signed_in' || state.status === 'signed_out') return response;

  const audit = authAuditRequestFromHeaders(request.headers, request.nextUrl.pathname);
  let failureReason = 'session_check_unavailable';
  let retryAfterSeconds = state.status === 'unavailable' ? state.retryAfterSeconds : null;
  if (state.status !== 'unavailable') {
    const nothingToEnd = state.status === 'ended' && state.retirement === 'none';
    const ended = nothingToEnd
      ? null
      : await bff.endBrowserSession(setup, request.headers.get('cookie'));
    if (ended === null || ended.kind === 'ended') {
      if (ended !== null) {
        await recordAuthEvent(audit, {
          action: 'auth.sign_out',
          outcome: 'success',
          method: 'uts',
        });
      }
      const headers = new Headers(response.headers);
      headers.append('set-cookie', bff.clearedCookie(setup, setup.cookies.session));
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    failureReason = ended.reason;
    retryAfterSeconds = ended.retryAfterSeconds;
  }
  await recordAuthEvent(audit, {
    action: 'auth.sign_out',
    outcome: 'failure',
    method: 'uts',
    failureReason,
  });
  if (response.headers.has('location')) {
    return bff.browserSessionResponse({
      status: 503,
      text: 'The sign-in could not be confirmed. Try again in a moment.',
      retryAfterSeconds,
    });
  }
  // NextAuth's client reads `url` from a JSON sign-in answer and takes its `error` as the outcome.
  return bff.browserSessionResponse({
    status: 503,
    json: { url: `${setup.appOrigin}/users/sign_in?error=SIGN-IN-UNFINISHED` },
    retryAfterSeconds,
  });
}

const issuesNextAuthSession = (response: Response) =>
  response.status < 400 &&
  response.headers.getSetCookie().some(value => nextAuthSessionCookieWrite(value) === 'issue');

/**
 * The NextAuth sign-in, entry and session exactly as before, wherever `UTS_BROWSER_SESSIONS` does
 * not select UTS (switch off, or a deployment without a registered UTS callback). A browser held
 * by a scoped (app-bound) authority keeps its scoped answers and reauthentication.
 */
async function nextAuthHandler(
  request: NextRequest,
  context: { params: Promise<{ nextauth: string[] }> }
) {
  const cookie = request.headers.get('cookie');
  const scoped =
    hasScopedBrowserAuthority(cookie) ||
    (hasBrowserBinding(cookie) &&
      (await readBrowserAuthority(cookie, NEXTAUTH_URL.startsWith('https://'))).kind !== 'initial');
  const { nextauth } = await context.params;
  const [action, provider] = nextauth;
  if (nextauth.length === 1 && action === 'session' && scoped) {
    return NextResponse.json(
      { browserAuthority: 'scoped' },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }
  const scopedReauth =
    provider !== 'openai' &&
    ((scoped && (action === 'signin' || action === 'callback')) ||
      (action === 'callback' && hasScopedOAuthAttempt(cookie)));
  if (scoped && action === 'signout') {
    return NextResponse.json({ error: 'browser_action_unavailable' }, { status: 409 });
  }
  if (request.method === 'GET') {
    // NextAuth v4 returns 500 for unsupported GET callbacks to credentials providers.
    if (action === 'callback' && (provider === 'email' || provider === 'passkey')) {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
    }
  }
  // A sign-in completed by this request sets the browser device cookie on
  // the response NextAuth builds.
  const authRequest = stripGitHubIssParam(request);
  return withWebSignInDevice(
    request,
    async () => {
      if (!scopedReauth) return nextAuthHttpHandler(authRequest, context);
      return withLegacyBrowserAttempt(
        request,
        nextauth,
        async (attempt, secure = false) =>
          attempt === undefined
            ? nextAuthHttpHandler(authRequest, context)
            : nextAuthHttpHandler(authRequest, context, options =>
                legacyOAuthAttemptOptions(options, attempt, secure)
              ),
        'reauth'
      );
    },
    issuesNextAuthSession
  );
}

async function handler(request: NextRequest, context: { params: Promise<{ nextauth: string[] }> }) {
  const environment = utsBrowserSessionEnvironment();
  if (environment === null) return nextAuthHandler(request, context);
  const cookie = request.headers.get('cookie');
  const { nextauth } = await context.params;
  const [action, provider] = nextauth;
  const scopedOpenAi = provider === 'openai';
  // The provider only registers /auth/openai/callback. There is no raw NextAuth
  // completion path when the ChatGPT browser handoff is enabled.
  if (scopedOpenAi && action !== 'signin') return browserSessionResponse({ status: 503 });
  if (nextauth.length === 1 && action === 'session') return nonRenewingSession();
  // The provider-link client needs metadata and CSRF even when an app session already exists.
  if (
    request.method === 'GET' &&
    nextauth.length === 1 &&
    (action === 'providers' || action === 'csrf')
  ) {
    // The development fake login signs in through the NextAuth form, whose credential callback
    // completes the same legacy-to-UTS migration as any returning account. Its POST needs the
    // browser binding the credential callback reserves, and CSRF is the only GET the form makes
    // before it, so this one request mints that binding.
    if (action === 'csrf' && allow_fake_login) {
      return withWebSignInDevice(
        request,
        () =>
          withLegacyBrowserAttempt(
            request,
            nextauth,
            () => nextAuthHttpHandler(request, context),
            'issue'
          ),
        issuesNextAuthSession
      );
    }
    return nextAuthHttpHandler(request, context);
  }
  const scoped =
    hasScopedBrowserAuthority(cookie) ||
    (hasBrowserBinding(cookie) &&
      (await readBrowserAuthority(cookie, NEXTAUTH_URL.startsWith('https://'))).kind !== 'initial');
  if (scoped && action === 'signout') {
    return NextResponse.json({ error: 'browser_action_unavailable' }, { status: 409 });
  }
  if (request.method === 'GET') {
    // NextAuth v4 returns 500 for unsupported GET callbacks to credentials providers.
    if (action === 'callback' && (provider === 'email' || provider === 'passkey')) {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
    }
  }
  // Browser sign-in starts at UTS, independent of any older session still on the request.
  if (action === 'signin' && (request.method === 'GET' || provider === undefined)) {
    const callbackUrl = request.nextUrl.searchParams.get('callbackUrl');
    const callbackPath =
      callbackUrl === null ? null : new URL(callbackUrl, 'http://localhost').pathname;
    return browserSessionResponse({
      status: 303,
      location: `${request.nextUrl.origin}/api/auth/uts/start${
        callbackPath === null ? '' : `?${new URLSearchParams({ callbackPath })}`
      }`,
    });
  }
  let migration = false;
  if (
    request.method === 'POST' &&
    (action === 'signin' || (action === 'callback' && provider === 'email'))
  ) {
    const form = await request
      .clone()
      .formData()
      .catch(() => null);
    const [callbackUrl, duplicate] = form?.getAll('callbackUrl') ?? [];
    if (typeof callbackUrl === 'string' && duplicate === undefined) {
      const location = legacyBrowserReturnPath(callbackUrl, new URL(NEXTAUTH_URL).origin);
      migration = guidedLegacyIntent(location) !== null;
    }
  }
  const link =
    provider !== undefined &&
    (action === 'signin' || (action === 'callback' && hasScopedOAuthAttempt(cookie)));
  // The development fake login is a credentials provider, not a link and not a guided move: it
  // signs in from the NextAuth form and parks the same legacy confirmation as a returning account.
  const fakeLogin = allow_fake_login && action === 'callback' && provider === 'fake-login';
  if (!scoped && !link && !migration && !fakeLogin && action === 'callback') {
    return browserSessionResponse({
      status: 400,
      text: 'The sign-in moved. Start the sign-in again.',
    });
  }

  // A sign-in completed by this request sets the browser device cookie on
  // the response NextAuth builds.
  const openAiStart = scopedOpenAi ? request.nextUrl.clone() : null;
  if (openAiStart !== null) openAiStart.search = '';
  const authRequest =
    openAiStart === null
      ? stripGitHubIssParam(request)
      : new NextRequest(openAiStart, request.clone());
  return withWebSignInDevice(
    request,
    async () => {
      if (!scoped && !link && !migration && !fakeLogin)
        return nextAuthHttpHandler(authRequest, context);
      const response = await withLegacyBrowserAttempt(
        request,
        nextauth,
        async (attempt, secure = false) => {
          if (attempt === undefined) {
            return scopedOpenAi
              ? browserSessionResponse({ status: 503 })
              : nextAuthHttpHandler(authRequest, context);
          }
          return nextAuthHttpHandler(authRequest, context, options =>
            legacyOAuthAttemptOptions(options, attempt, secure)
          );
        },
        migration ? 'migration' : link ? 'link' : scoped ? 'reauth' : 'issue'
      );
      return cookieValues(cookie, browserSessionCookieNames(environment).session).length === 0
        ? response
        : replacingStaleUtsSession(request, response);
    },
    issuesNextAuthSession
  );
}

export { handler as GET, handler as POST };
