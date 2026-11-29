import type { NextRequest } from 'next/server';
import {
  browserSessionResponse,
  browserSessionSetup,
  isAppOriginSubmission,
  startBrowserSignIn,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isSameOriginNavigation } from '@/lib/auth/same-origin';
import {
  browserReservationIsLive,
  createBrowserBinding,
  readBrowserAuthority,
  recoverBrowserAuthority,
  storeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

/**
 * Starts a UTS browser sign-in (design 5.5): a new PKCE transaction in an HTTP-only cookie, then a
 * 303 to the environment's UTS authorization endpoint. 404 wherever `UTS_BROWSER_SESSIONS` is
 * off. Only a navigation the app started (or a typed URL) on the origin of the registered callback
 * may start one, since the transaction cookie must come back to that callback. `callbackPath` names
 * the app page to return to; anything that is not a page path returns to `/`.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const setup = browserSessionSetup();
  if (setup === null) return browserSessionResponse({ status: 404 });
  if (request.nextUrl.origin !== setup.appOrigin || !isSameOriginNavigation(request)) {
    return browserSessionResponse({ status: 403, text: 'Start the sign-in from the app.' });
  }
  const secure = setup.appOrigin.startsWith('https://');
  const cookieHeader = request.headers.get('cookie');
  try {
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unbound') {
      return browserSessionResponse({
        status: 303,
        location: `${setup.appOrigin}${request.nextUrl.pathname}${request.nextUrl.search}`,
        setCookies: [await createBrowserBinding(secure)],
      });
    }
    if (selected.kind === 'missing_credential') {
      return browserSessionResponse({
        status: 409,
        text: 'The prior browser session cannot yet be retired.',
      });
    }
    const recovered =
      selected.kind === 'recoverable' && isAppOriginSubmission(setup, request)
        ? await recoverBrowserAuthority(selected, cookieHeader, secure)
        : undefined;
    const authority =
      selected.kind === 'unavailable'
        ? undefined
        : selected.kind === 'recoverable'
          ? recovered?.authority
          : selected.authority;
    if (authority !== undefined && !browserReservationIsLive(authority)) {
      const returnTo = request.nextUrl.searchParams.getAll('callbackPath');
      const { location, setCookie } = startBrowserSignIn(
        setup,
        returnTo.length === 1 ? returnTo[0] : null
      );
      const state = new URL(location).searchParams.get('state');
      if (state !== null) {
        await storeBrowserContinuation(state, authority, { kind: 'uts_start' }, 600);
        return browserSessionResponse({
          status: 303,
          location,
          setCookies: [setCookie, ...(recovered?.setCookies ?? [])],
        });
      }
    }
  } catch {
    // A callback must not exchange a code without a saved original generation.
  }
  return browserSessionResponse({ status: 503, text: 'This browser could not start sign-in yet.' });
}
