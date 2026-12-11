import { nextAuthHttpHandler } from '@/lib/user/next-auth-options';
import { withWebSignInDevice } from '@/lib/auth/web-sign-in-device';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { authAuditRequestFromHeaders, recordAuthEvent } from '@/lib/auth/auth-audit';
import {
  hasScopedOAuthAttempt,
  legacyOAuthAttemptOptions,
  withLegacyBrowserAttempt,
} from '@/lib/auth/legacy-browser-attempt';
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
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  browserSessionCookieNames,
  cookieValues,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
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
      html: {
        title: 'Sign-in could not be confirmed',
        message: 'The sign-in could not be confirmed. Try again in a moment.',
        tone: 'warning',
        primaryAction: { kind: 'link', label: 'Try again', href: '/users/sign_in' },
        secondaryAction: { label: 'Return to Kilo', href: '/' },
      },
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
      retryAfterSeconds,
      html: {
        title: 'Sign-in could not be confirmed',
        message: 'The sign-in could not be confirmed. Try again in a moment.',
        tone: 'warning',
        primaryAction: { kind: 'link', label: 'Try again', href: '/users/sign_in' },
        secondaryAction: { label: 'Return to Kilo', href: '/' },
        appOrigin: setup.appOrigin,
      },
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
  context: { params: Promise<{ nextauth: string[] }> },
  resumeApple = false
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
        resumeApple ? 'link' : 'reauth'
      );
    },
    issuesNextAuthSession
  );
}

/**
 * The entry an outstanding legacy sign-up magic link must restart at, or null. A pre-deploy
 * sign-up link carries a token and a `signup=true` after-sign-in callback; the retired signup
 * bridge no longer completes it, and a plain-text refusal leaves NextAuth's client spinning.
 */
async function retiredSignupEmailLink(request: NextRequest): Promise<string | null> {
  let token = request.nextUrl.searchParams.get('token');
  let callbackUrl = request.nextUrl.searchParams.get('callbackUrl');
  if (request.method === 'POST') {
    const form = await request
      .clone()
      .formData()
      .catch(() => null);
    if (form !== null) {
      const [value, duplicate] = form.getAll('callbackUrl');
      if (callbackUrl === null && typeof value === 'string' && duplicate === undefined)
        callbackUrl = value;
      if (token === null) {
        const bodyToken = form.get('token');
        token = typeof bodyToken === 'string' ? bodyToken : null;
      }
    }
  }
  if (token === null || token === '' || callbackUrl === null) return null;
  try {
    const target = new URL(callbackUrl, request.nextUrl.origin);
    return target.pathname === '/users/after-sign-in' &&
      target.searchParams.get('signup') === 'true'
      ? '/users/sign_up'
      : null;
  } catch {
    return null;
  }
}

async function handlerInner(
  request: NextRequest,
  context: { params: Promise<{ nextauth: string[] }> }
) {
  const cookie = request.headers.get('cookie');
  const { nextauth } = await context.params;
  const [action, provider] = nextauth;
  if (
    nextauth.length === 2 &&
    action === 'callback' &&
    provider === 'apple' &&
    request.method === 'POST' &&
    hasScopedOAuthAttempt(cookie)
  ) {
    return nextAuthHandler(request, context, true);
  }
  if (!servesUtsBrowserSignIn()) return nextAuthHandler(request, context);
  const scopedOpenAi = provider === 'openai';
  // The provider only registers /auth/openai/callback. There is no raw NextAuth
  // completion path when the ChatGPT browser handoff is enabled.
  if (scopedOpenAi && action !== 'signin')
    return request.method === 'GET' && action === 'callback'
      ? browserSessionResponse({
          status: 503,
          html: {
            title: 'Sign-in could not be confirmed',
            message: 'The sign-in could not be confirmed. Try again in a moment.',
            tone: 'warning',
            primaryAction: { kind: 'link', label: 'Try again', href: '/users/sign_in' },
            secondaryAction: { label: 'Return to Kilo', href: '/' },
          },
        })
      : browserSessionResponse({ status: 503 });
  if (nextauth.length === 1 && action === 'session') return nonRenewingSession();
  // The provider-link client needs metadata and CSRF even when an app session already exists.
  if (
    request.method === 'GET' &&
    nextauth.length === 1 &&
    (action === 'providers' || action === 'csrf')
  ) {
    if (action === 'providers') return nextAuthHttpHandler(request, context);
    return withLegacyBrowserAttempt(request, nextauth, () => nextAuthHttpHandler(request, context));
  }
  let authorityRead: Promise<BrowserAuthorityRead> | undefined;
  const browserAuthority = () =>
    (authorityRead ??= readBrowserAuthority(cookie, NEXTAUTH_URL.startsWith('https://')));
  const scoped =
    hasScopedBrowserAuthority(cookie) ||
    (hasBrowserBinding(cookie) && (await browserAuthority()).kind !== 'initial');
  // A sign-up magic link sent before this deployment cannot finish on the retired bridge: restart
  // at the create entry without settling anything. The client that exchanges it expects JSON `url`.
  // The old signup bridge admitted an `ended` authority, and an orphan authority cookie reads as
  // `unbound`; both are signed out, like no authority at all.
  if (provider === 'email' && (action === 'signin' || action === 'callback')) {
    const retired = await retiredSignupEmailLink(request);
    if (retired !== null) {
      const held = hasScopedBrowserAuthority(cookie) || hasBrowserBinding(cookie);
      const selected = held ? await browserAuthority() : null;
      if (
        selected === null ||
        selected.kind === 'initial' ||
        selected.kind === 'ended' ||
        selected.kind === 'unbound'
      ) {
        return request.method === 'GET'
          ? browserSessionResponse({ status: 303, location: retired })
          : browserSessionResponse({ status: 200, json: { url: retired } });
      }
    }
  }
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
  const link =
    provider !== undefined &&
    (action === 'signin' || (action === 'callback' && hasScopedOAuthAttempt(cookie)));
  if (!scoped && !link && action === 'callback') {
    return browserSessionResponse({
      status: 400,
      html: {
        title: 'The sign-in moved',
        message: 'The sign-in moved. Start the sign-in again.',
        tone: 'error',
        primaryAction: { kind: 'link', label: 'Start sign-in again', href: '/users/sign_in' },
        secondaryAction: { label: 'Return to Kilo', href: '/' },
      },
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
      if (!scoped && !link) return nextAuthHttpHandler(authRequest, context);
      const response = await withLegacyBrowserAttempt(
        request,
        nextauth,
        async (attempt, secure = false) => {
          if (attempt === undefined) {
            return scopedOpenAi
              ? request.method === 'GET'
                ? browserSessionResponse({
                    status: 503,
                    html: {
                      title: 'Sign-in could not be confirmed',
                      message: 'The sign-in could not be confirmed. Try again in a moment.',
                      tone: 'warning',
                      primaryAction: {
                        kind: 'link',
                        label: 'Try again',
                        href: '/users/sign_in',
                      },
                      secondaryAction: { label: 'Return to Kilo', href: '/' },
                    },
                  })
                : browserSessionResponse({ status: 503 })
              : nextAuthHttpHandler(authRequest, context);
          }
          return nextAuthHttpHandler(authRequest, context, options =>
            legacyOAuthAttemptOptions(options, attempt, secure)
          );
        },
        link ? 'link' : 'reauth'
      );
      const environment = utsBrowserSessionEnvironment();
      return environment === null ||
        cookieValues(cookie, browserSessionCookieNames(environment).session).length === 0
        ? response
        : replacingStaleUtsSession(request, response);
    },
    issuesNextAuthSession
  );
}

/**
 * Every `/api/auth/callback/*` answer — the styled HTML errors, a NextAuth redirect, or the
 * JSON `{ url }` a POST callback returns — refuses framing and leaks no referrer. The generic
 * header rules exclude callback paths (their HTML pages own strict values), so the route sets
 * these itself whenever the response did not already; body and status never change.
 */
async function handler(request: NextRequest, context: { params: Promise<{ nextauth: string[] }> }) {
  const response = await handlerInner(request, context);
  const { nextauth } = await context.params;
  if (nextauth[0] === 'callback') {
    const needsXfo = !response.headers.has('x-frame-options');
    const needsRp = !response.headers.has('referrer-policy');
    if (needsXfo || needsRp) {
      const headers = new Headers(response.headers);
      if (needsXfo) headers.set('X-Frame-Options', 'DENY');
      if (needsRp) headers.set('Referrer-Policy', 'no-referrer');
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
  }
  return response;
}

export { handler as GET, handler as POST };
