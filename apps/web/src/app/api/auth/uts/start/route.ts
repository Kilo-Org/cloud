import type { NextRequest } from 'next/server';
import {
  browserSessionResponse,
  browserSessionSetup,
  isAppOriginRequest,
  isAppOriginSubmission,
  startBrowserRecovery,
  startBrowserSignIn,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isSameOriginNavigation } from '@/lib/auth/same-origin';
import { credentialSessionRef } from '@kilocode/web-shared/lib/uts-bff/credential-issuer';
import {
  browserReservationIsLive,
  createBrowserBinding,
  isBrowserStartRecovery,
  readBrowserAuthority,
  recoverBrowserAuthority,
  staleBrowserAuthorityCookies,
  storeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { utsBrowserSignInEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

/**
 * Starts a UTS browser sign-in (design 5.5): a new PKCE transaction in an HTTP-only cookie, then a
 * 303 to the environment's UTS authorization endpoint. 404 wherever the deployment does not
 * serve UTS browser sessions; 503, never a legacy sign-in, while `UTS_BROWSER_SESSIONS` is not on
 * (the switch the issuer's `kilo-web` authorization reads too). Only a navigation the app started
 * (or a typed URL) on the origin of the registered callback may start one, since the transaction
 * cookie must come back to that callback. `callbackPath` names the app page to return to; anything
 * that is not a page path returns to `/`. No prior Web session is required: UTS is the browser
 * sign-in.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const reauth = request.nextUrl.searchParams.getAll('reauth');
  const setup = browserSessionSetup();
  if (setup === null || utsBrowserSignInEnvironment() === null) {
    return setup === null && reauth.length === 0
      ? browserSessionResponse({ status: 404 })
      : browserSessionResponse({
          status: 503,
          text:
            reauth.length === 0
              ? 'Sign-in is temporarily unavailable. Try again in a few minutes.'
              : 'A new sign-in is unavailable. Your current session has not ended.',
        });
  }
  if (
    !isAppOriginRequest(setup, request, new URL(request.url)) ||
    !isSameOriginNavigation(request)
  ) {
    return browserSessionResponse({ status: 403, text: 'Start the sign-in from the app.' });
  }
  const secure = setup.appOrigin.startsWith('https://');
  const cookieHeader = request.headers.get('cookie');
  let expiryCookies: readonly string[] = [];
  let started: { location: string; setCookie: string } | undefined;
  try {
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (reauth.length > 0 && selected.kind === 'unavailable') {
      return browserSessionResponse({
        status: 503,
        text: 'Could not check your sign-in. Your current session has not ended.',
      });
    }
    if (
      reauth.length > 0 &&
      (reauth.length !== 1 ||
        selected.kind !== 'current' ||
        selected.authority.family !== 'uts' ||
        selected.authority.user_id === null ||
        reauth[0] !== credentialSessionRef(selected.authority.generation))
    ) {
      return browserSessionResponse({
        status: 409,
        text: 'Your sign-in has changed. Reload the account page.',
      });
    }
    const recover =
      selected.kind === 'recoverable' ||
      (selected.kind === 'ended' && isBrowserStartRecovery(selected.authority));
    expiryCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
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
        setCookies: expiryCookies,
      });
    }
    const authority = selected.kind === 'unavailable' ? undefined : selected.authority;
    if (
      authority !== undefined &&
      (recover ? isAppOriginSubmission(setup, request) : !browserReservationIsLive(authority))
    ) {
      const returnTo = request.nextUrl.searchParams.getAll('callbackPath');
      const pending =
        reauth.length === 0
          ? startBrowserSignIn(setup, returnTo.length === 1 ? returnTo[0] : null)
          : await startBrowserRecovery(setup, returnTo.length === 1 ? returnTo[0] : null);
      if (pending === null) {
        return browserSessionResponse({
          status: 503,
          text: 'A new sign-in is unavailable. Your current session has not ended.',
        });
      }
      const state = new URL(pending.location).searchParams.get('state');
      if (state !== null) {
        if (recover) {
          const recovered = await recoverBrowserAuthority(selected, cookieHeader, secure, state);
          if (recovered === undefined) {
            return browserSessionResponse({
              status: 503,
              text: 'This browser could not start sign-in yet.',
            });
          }
          expiryCookies = recovered.setCookies;
        } else {
          await storeBrowserContinuation(
            state,
            authority,
            {
              kind: 'uts_start',
              ...(reauth.length === 0 ? {} : { user_id: authority.user_id }),
            },
            600
          );
        }
        started = pending;
      }
    }
  } catch {
    // A callback must not exchange a code without a saved original generation.
  }
  return browserSessionResponse(
    started === undefined
      ? {
          status: 503,
          text: 'This browser could not start sign-in yet.',
          setCookies: expiryCookies,
        }
      : {
          status: 303,
          location: started.location,
          setCookies: [started.setCookie, ...expiryCookies],
        }
  );
}
