import { nextAuthHttpHandler } from '@/lib/user/next-auth-options';
import { withWebSignInDevice } from '@/lib/auth/web-sign-in-device';
import { authAuditRequestFromHeaders, recordAuthEvent } from '@/lib/auth/auth-audit';
import { withLegacyBrowserAttempt } from '@/lib/auth/legacy-browser-attempt';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import type { BrowserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { hasScopedBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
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

async function handler(request: NextRequest, context: { params: Promise<{ nextauth: string[] }> }) {
  const environment = utsBrowserSessionEnvironment();
  if (environment !== null || hasScopedBrowserAuthority(request.headers.get('cookie'))) {
    const { nextauth } = await context.params;
    if (nextauth.length === 1 && nextauth[0] === 'session') return nonRenewingSession();
  }

  if (request.method === 'GET') {
    const { nextauth } = await context.params;
    const [action, provider] = nextauth;

    // NextAuth v4 returns 500 for unsupported GET callbacks to credentials providers.
    if (action === 'callback' && (provider === 'email' || provider === 'passkey')) {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
    }
  }

  // A sign-in completed by this request sets the browser device cookie on
  // the response NextAuth builds.
  const legacyHandler = () => nextAuthHttpHandler(stripGitHubIssParam(request), context);
  const response = await withWebSignInDevice(request, async () => {
    if (environment === null) return legacyHandler();
    const { nextauth } = await context.params;
    return withLegacyBrowserAttempt(request, nextauth, legacyHandler);
  });
  if (
    environment === null ||
    cookieValues(request.headers.get('cookie'), browserSessionCookieNames(environment).session)
      .length === 0
  ) {
    return response;
  }
  return replacingStaleUtsSession(request, response);
}

export { handler as GET, handler as POST };
