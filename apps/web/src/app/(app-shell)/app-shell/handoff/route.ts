import type { NextRequest, NextResponse } from 'next/server';
import {
  readScopedUtsBrowserSession,
  type ScopedUtsBrowserSession,
} from '@kilocode/web-shared/lib/user/server';
import { consumeAppShellHandoff } from '@/lib/app-shell/handoff-token';
import { appShellRedirect } from '@/lib/app-shell/redirect';
import {
  APP_SHELL_ACCOUNT_UNAVAILABLE_PATH,
  APP_SHELL_EXPIRED_PATH,
} from '@/lib/app-shell/shell-paths';
import {
  APP_SHELL_SESSION_COOKIE,
  appShellSessionCookieOptions,
  bindAppShellSession,
  createAppShellSessionToken,
  loadAppShellUser,
} from '@/lib/app-shell/session';

/**
 * The native app's entry point into the shell. The token is single use: the
 * first request consumes it and receives the session cookie plus a redirect to
 * the target that was stored with it. Anything else — a missing token, a
 * replay, an expired row, an account that the web session path refuses, or a
 * UTS browser session the mint was bound to and that has since ended — lands
 * on a terminal "return to the app" page instead of a sign-in page or a full
 * web page.
 */
export async function GET(request: NextRequest) {
  const token = request.nextUrl.searchParams.get('token');
  if (!token) return noStore(appShellRedirect(APP_SHELL_EXPIRED_PATH));
  // The request's browser session is resolved only when the token is bound to
  // one; a legacy hand-off is spent without asking UTS.
  let browser: ScopedUtsBrowserSession | null = null;
  const handoff = await consumeAppShellHandoff(token, async () => {
    browser = await readScopedUtsBrowserSession(request.headers.get('cookie'));
    return browser;
  });

  if (!handoff) {
    return noStore(appShellRedirect(APP_SHELL_EXPIRED_PATH));
  }

  // The mint already refuses a blocked account, but the token lives for two
  // minutes: re-read the account here so a block or a session revocation
  // recorded in that window cannot become an hour-long session.
  const session = bindAppShellSession(
    handoff.userId,
    handoff.webSessionPepper,
    handoff.utsSessionId
  );
  const lookup = await loadAppShellUser(session, { browser });
  if (lookup.status === 'restricted') {
    return noStore(appShellRedirect(APP_SHELL_ACCOUNT_UNAVAILABLE_PATH));
  }
  if (lookup.status !== 'active') {
    return noStore(appShellRedirect(APP_SHELL_EXPIRED_PATH));
  }

  const response = appShellRedirect(handoff.targetPath);
  response.cookies.set(
    APP_SHELL_SESSION_COOKIE,
    await createAppShellSessionToken(session),
    appShellSessionCookieOptions()
  );
  return noStore(response);
}

/**
 * The URL carries a one-time credential, so neither the response nor the page
 * it redirects to may be cached, and no referrer may carry the URL onward.
 */
function noStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'no-store, max-age=0');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}
