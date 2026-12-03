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
import type { BrowserCohortKeyring } from '@kilocode/web-shared/lib/uts-bff/web-browser-cohort-key';
import {
  browserReservationIsLive,
  createBrowserBinding,
  createLegacyBrowserBinding,
  isBrowserStartRecovery,
  readBrowserAuthority,
  recoverBrowserAuthority,
  staleBrowserAuthorityCookies,
  storeBrowserContinuation,
  storeBrowserCohortStart,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import {
  browserSessionCohortKeys,
  browserSessionCohortStage,
  browserSessionStaffSubject,
  cohortSessionId,
  readBrowserCohortId,
  readBrowserCohortLaunch,
  type BrowserCohortLaunch,
} from '@/lib/auth/browser-session-cohort';

const ATTEMPT_PATTERN = /^[A-Za-z0-9_-]{43}$/;

type VerifiedCohortLaunch = {
  launch: BrowserCohortLaunch;
  sessionId: string | undefined;
  pepper: string | null;
};

/** Verify the already-selected launch without re-evaluating its rollout stage. */
async function cohortLaunch(
  request: NextRequest,
  secure: boolean,
  cookieHeader: string | null,
  selected: BrowserAuthorityRead,
  keys: BrowserCohortKeyring
): Promise<VerifiedCohortLaunch | Response | null> {
  const attempts = request.nextUrl.searchParams.getAll('attempt');
  const [attempt] = attempts;
  if (attempts.length !== 1 || attempt === undefined || !ATTEMPT_PATTERN.test(attempt)) {
    return null;
  }
  const launch = readBrowserCohortLaunch({ secure, keys, cookieHeader, attempt });
  const cohortId = readBrowserCohortId(cookieHeader, secure, keys);
  const returnPaths = request.nextUrl.searchParams.getAll('callbackPath');
  if (
    launch === null ||
    cohortId === null ||
    launch.cohortId !== cohortId ||
    returnPaths.length !== 1 ||
    returnPaths[0] !== launch.returnPath
  ) {
    return null;
  }
  if (
    selected.kind === 'current'
      ? selected.authority.user_id !== launch.subject
      : selected.kind !== 'unbound' && selected.kind !== 'initial'
  ) {
    return null;
  }
  const auth = await getUserFromSessionForCredentialIssuance();
  if (auth.sessionCheckUnavailable) return auth.authFailedResponse;
  const { user } = auth;
  if (
    user?.id !== launch.subject ||
    (launch.requiresStaff &&
      (selected.kind !== 'current' || (await browserSessionStaffSubject(user.id)) === null))
  ) {
    return null;
  }
  return {
    launch,
    sessionId: cohortSessionId(auth.webSessionId, cookieHeader),
    pepper: auth.webSessionPepper ?? null,
  };
}

/**
 * Starts a UTS browser sign-in (design 5.5): a new PKCE transaction in an HTTP-only cookie, then a
 * 303 to the environment's UTS authorization endpoint. 404 wherever `UTS_BROWSER_SESSIONS` is
 * off. Only a navigation the app started (or a typed URL) on the origin of the registered callback
 * may start one, since the transaction cookie must come back to that callback. `callbackPath` names
 * the app page to return to; anything that is not a page path returns to `/`.
 */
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
    if (selected.kind === 'unavailable') {
      return browserSessionResponse({
        status: 503,
        text: 'Could not check your sign-in. Your current session has not ended.',
      });
    }
    // Computed once, before any early answer, so a stray authority cookie whose binding is
    // gone is expired on every response, not only when a new binding is minted.
    if (isAppOriginRequest(setup, request, new URL(request.url))) {
      expiryCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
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
        setCookies: expiryCookies,
      });
    }
    let verified: VerifiedCohortLaunch | null = null;
    const hasAttempt = request.nextUrl.searchParams.has('attempt');
    const recover =
      selected.kind === 'recoverable' ||
      (selected.kind === 'ended' && isBrowserStartRecovery(selected.authority));
    if (
      reauth.length === 0 &&
      (hasAttempt ||
        (!recover &&
          selected.kind !== 'missing_credential' &&
          browserSessionCohortStage() !== 'off'))
    ) {
      const keys = await browserSessionCohortKeys();
      if (keys === null) {
        return browserSessionResponse({
          status: 503,
          text: 'A new sign-in is unavailable. Your current session has not ended.',
          setCookies: expiryCookies,
        });
      }
      const result = await cohortLaunch(request, secure, cookieHeader, selected, keys);
      if (result instanceof Response) {
        for (const cookie of expiryCookies) result.headers.append('Set-Cookie', cookie);
        return result;
      }
      if (result === null) {
        return browserSessionResponse({
          status: 403,
          text: 'Start the sign-in from the app.',
          setCookies: expiryCookies,
        });
      }
      verified = result;
    }
    if (selected.kind === 'unbound') {
      if (verified !== null && verified.sessionId === undefined) {
        return browserSessionResponse({
          status: 409,
          text: 'Your sign-in has changed. Reload the account page.',
          setCookies: expiryCookies,
        });
      }
      return browserSessionResponse({
        status: 303,
        location: `${setup.appOrigin}${request.nextUrl.pathname}${request.nextUrl.search}`,
        setCookies: [
          ...expiryCookies,
          verified?.sessionId === undefined
            ? await createBrowserBinding(secure)
            : await createLegacyBrowserBinding(secure, {
                userId: verified.launch.subject,
                webSessionId: verified.sessionId,
                webSessionPepper: verified.pepper,
              }),
        ],
      });
    }
    if (selected.kind === 'missing_credential') {
      return browserSessionResponse({
        status: 409,
        text: 'The prior browser session cannot yet be retired.',
        setCookies: expiryCookies,
      });
    }
    const authority = selected.authority;
    if (recover ? isAppOriginSubmission(setup, request) : !browserReservationIsLive(authority)) {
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
        } else if (verified === null) {
          await storeBrowserContinuation(
            state,
            authority,
            {
              kind: 'uts_start',
              ...(reauth.length === 0 ? {} : { user_id: authority.user_id }),
            },
            600
          );
        } else {
          const { launch } = verified;
          const startedOnce = await storeBrowserCohortStart(
            state,
            authority,
            {
              launch_cohort_id: launch.cohortId,
              expected_subject: launch.subject,
              ...(launch.provider === null ? {} : { selected_provider: launch.provider }),
            },
            launch.attempt
          );
          if (!startedOnce)
            return browserSessionResponse({
              status: 409,
              text: 'This sign-in has already started.',
              setCookies: expiryCookies,
            });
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
