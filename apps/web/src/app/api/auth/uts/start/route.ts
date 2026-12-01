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
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  browserSessionCohortStage,
  readBrowserCohortId,
  readBrowserCohortLaunch,
} from '@/lib/auth/browser-session-cohort';
import {
  browserReservationIsLive,
  createBrowserBinding,
  readBrowserAuthority,
  recoverBrowserAuthority,
  staleBrowserAuthorityCookies,
  storeBrowserContinuation,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

/**
 * Starts a UTS browser sign-in (design 5.5): a new PKCE transaction in an HTTP-only cookie, then a
 * 303 to the environment's UTS authorization endpoint. 404 wherever `UTS_BROWSER_SESSIONS` is
 * off. Only a navigation the app started (or a typed URL) on the origin of the registered callback
 * may start one, since the transaction cookie must come back to that callback. `callbackPath` names
 * the app page to return to; anything that is not a page path returns to `/`.
 */
/**
 * While a cohort stage is on, a fresh launch carries the proof the sign-in flow minted for it: the
 * same browser id, the exact return path and, for a staff browser, the intended subject. A direct
 * or forged launch has none of these and is refused, so the stage cannot be bypassed. Reauth and
 * recovery launches are independent of the cohort and never take this route.
 */
async function cohortLaunchSubject(
  request: NextRequest,
  secure: boolean,
  cookieHeader: string | null,
  selected: BrowserAuthorityRead
): Promise<{ subject: string | null } | null> {
  const launch = readBrowserCohortLaunch({
    secure,
    secret: await readNextAuthSecret(),
    cookieHeader,
  });
  const cohortId = readBrowserCohortId(cookieHeader, secure);
  const returnPaths = request.nextUrl.searchParams.getAll('callbackPath');
  const identity = selected.kind === 'current' ? selected.authority.user_id : null;
  if (
    launch === null ||
    cohortId === null ||
    launch.cohortId !== cohortId ||
    returnPaths.length !== 1 ||
    returnPaths[0] !== launch.returnPath ||
    (launch.subject !== null && launch.subject !== identity)
  ) {
    return null;
  }
  if (launch.subject !== null) {
    const subject = await findUserById(launch.subject).catch(() => undefined);
    if (subject?.is_admin !== true) return null;
  }
  return { subject: launch.subject };
}

export async function GET(request: NextRequest): Promise<Response> {
  const reauth = request.nextUrl.searchParams.getAll('reauth');
  const setup = browserSessionSetup();
  if (setup === null) {
    return reauth.length === 0
      ? browserSessionResponse({ status: 404 })
      : browserSessionResponse({
          status: 503,
          text: 'A new sign-in is unavailable. Your current session has not ended.',
        });
  }
  if (request.nextUrl.origin !== setup.appOrigin || !isSameOriginNavigation(request)) {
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
    const cohortStage = reauth.length === 0 ? browserSessionCohortStage() : 'off';
    const launch =
      cohortStage === 'off'
        ? null
        : await cohortLaunchSubject(request, secure, cookieHeader, selected);
    if (cohortStage !== 'off' && launch === null) {
      return browserSessionResponse({ status: 403, text: 'Start the sign-in from the app.' });
    }
    if (isAppOriginRequest(setup, request, new URL(request.url))) {
      expiryCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
    }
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
    const recovered =
      selected.kind === 'recoverable' && isAppOriginSubmission(setup, request)
        ? await recoverBrowserAuthority(selected, cookieHeader, secure)
        : undefined;
    if (recovered !== undefined) expiryCookies = recovered.setCookies;
    const authority =
      selected.kind === 'unavailable'
        ? undefined
        : selected.kind === 'recoverable'
          ? recovered?.authority
          : selected.authority;
    if (authority !== undefined && !browserReservationIsLive(authority)) {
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
        await storeBrowserContinuation(
          state,
          authority,
          {
            kind: 'uts_start',
            ...(reauth.length === 0 ? {} : { user_id: authority.user_id }),
            ...(launch?.subject == null ? {} : { facts: { expected_subject: launch.subject } }),
          },
          600
        );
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
