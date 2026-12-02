import type { NextRequest, NextResponse } from 'next/server';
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
  readRequestUtsBrowserSession,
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
  const token = request.nextUrl.searchParams.get('token') ?? '';
  const handoff = await consumeAppShellHandoff(token);

  if (!handoff) {
    return noStore(appShellRedirect(APP_SHELL_EXPIRED_PATH));
  }

  // A hand-off minted from a UTS browser session is bound to that session, not
  // only to the account pepper: ending the session at UTS (one device's, not
  // "sign out everywhere") must end the hand-off too. The session the request
  // carries now must be the live one the mint recorded, for the same account.
  let currentUtsSessionId: string | null = null;
  if (handoff.utsSessionId !== null) {
    const carried = await readRequestUtsBrowserSession(request.headers.get('cookie'));
    if (
      carried === null ||
      carried.sessionId !== handoff.utsSessionId ||
      carried.subject !== handoff.userId
    ) {
      return noStore(appShellRedirect(APP_SHELL_EXPIRED_PATH));
    }
    currentUtsSessionId = carried.sessionId;
  }

  // The mint already refuses a blocked account, but the token lives for two
  // minutes: re-read the account here so a block or a session revocation
  // recorded in that window cannot become an hour-long session.
  const session = bindAppShellSession(
    handoff.userId,
    handoff.webSessionPepper,
    handoff.utsSessionId
  );
  const lookup =
    handoff.utsSessionId === null
      ? await loadAppShellUser(session)
      : await loadAppShellUser(session, { currentUtsSessionId });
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
