import type { NextRequest } from 'next/server';
import {
  browserSessionResponse,
  browserSessionSetup,
  isAppOriginRequest,
  isAppOriginSubmission,
  safeReturnPath,
  startBrowserRecovery,
  startBrowserSignIn,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { signInRoutingHint } from '@kilocode/web-shared/lib/uts-bff/browser-signin-hint';
import { SIGNIN_BUCKET_HEADER } from '@kilocode/web-shared/lib/uts-bff/browser-signin-bucket';
import {
  hasVerifiedUtsBrowser,
  readBrowserSignInStage,
  startIsAdmitted,
  utsCallbackMayPublish,
  type BrowserSignInStage,
} from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import {
  getBrowserSessionState,
  getUserFromSessionForCredentialIssuance,
} from '@kilocode/web-shared/lib/user/server';
import {
  hasNextAuthSessionCookie,
  hasUtsBrowserCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { isSameOriginNavigation } from '@/lib/auth/same-origin';
import { credentialSessionRef } from '@kilocode/web-shared/lib/uts-bff/credential-issuer';
import {
  browserReservation,
  browserReservationIsLive,
  createBrowserBinding,
  isBrowserStartRecovery,
  readBrowserAuthority,
  readBrowserContinuationForAuthority,
  releaseBrowserReservation,
  recoverBrowserAuthority,
  staleBrowserAuthorityCookies,
  storeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

const START_PATH = '/api/auth/uts/start';

/** The one value of a query parameter; absent and repeated are both null. */
function single(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? values[0] : null;
}

/**
 * Whether this request is a speculative fetch (a prefetch or prerender), which must never start a
 * transaction. Next's router marks its own prefetches; the Fetch Metadata and `Purpose` headers
 * cover the browser's own speculation.
 */
function isSpeculative(request: Request): boolean {
  if (request.method === 'HEAD') return true;
  if (request.headers.get('next-router-prefetch') === '1') return true;
  if (request.headers.get('x-middleware-prefetch') === '1') return true;
  const purpose = `${request.headers.get('sec-purpose') ?? ''},${request.headers.get('purpose') ?? ''}`;
  return purpose.split(',').some(value => /^\s*(?:prefetch|prerender)/i.test(value));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The one validated routing hint of this request, or null. Repeated names are dropped. */
function requestedHint(params: URLSearchParams) {
  const sso = single(params, 'sso');
  const domain = single(params, 'domain');
  return signInRoutingHint({
    ...(sso === null ? {} : { sso }),
    ...(domain === null ? {} : { domain }),
  });
}

/**
 * The state-free answer to an arrival the start route cannot admit: a cross-site or headerless
 * navigation. It writes no cookie, opens no transaction and makes no issuer call; its button is a
 * same-origin form submission, so the fresh start is admitted by `Origin` alone. Only the safe
 * callback path and the normalized SSO hint survive into the action.
 */
function continuePage(setup: BrowserSessionSetup, params: URLSearchParams): Response {
  const action = new URLSearchParams();
  const returnTo = single(params, 'callbackPath');
  if (returnTo !== null && safeReturnPath(returnTo) !== null) action.set('callbackPath', returnTo);
  const hint = requestedHint(params);
  if (hint?.sso) action.set('sso', 'true');
  if (hint?.domain) action.set('domain', hint.domain);
  if (single(params, 'entry') === 'internal') action.set('entry', 'internal');
  const query = action.toString();
  const formAction = `${setup.appOrigin}${START_PATH}${query === '' ? '' : `?${query}`}`;
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<meta name="robots" content="noindex">` +
      `<title>Sign in to Kilo</title></head>` +
      `<body><main><h1>Sign in to Kilo.</h1><p>Finish signing in from this page.</p>` +
      `<form method="post" action="${escapeHtml(formAction)}">` +
      `<button type="submit">Continue to Kilo</button></form></main></body></html>`,
    {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        // `same-origin` keeps the form POST's `Origin` at the app origin; `no-referrer` makes
        // Chromium send `Origin: null`, which the login-CSRF gate refuses.
        'Referrer-Policy': 'same-origin',
      },
    }
  );
}

async function setupUnavailable(reauth: readonly string[]): Promise<Response> {
  return reauth.length === 0
    ? browserSessionResponse({ status: 404 })
    : browserSessionResponse({
        status: 503,
        text: 'A new sign-in is unavailable. Your current session has not ended.',
      });
}

function legacyEntry(setup: BrowserSessionSetup, params: URLSearchParams): Response | null {
  if (single(params, 'entry') !== 'legacy') return null;
  const query = new URLSearchParams({ entry: 'legacy' });
  const path = safeReturnPath(single(params, 'callbackPath') ?? '');
  if (path !== null) query.set('callbackPath', path);
  return browserSessionResponse({
    status: 303,
    location: `${setup.appOrigin}/users/sign_in?${query}`,
  });
}

/**
 * The ramp's admission (design §4.1): a start is minted only for a browser the ramp serves, or
 * one that already holds an established UTS session (a reauth of a live session). A binding or a
 * scoped authority cookie is a marker, not a session, and never admits a new UTS start: at
 * `off`/unavailable no new UTS issuance happens for anyone without a live session. A 404 is
 * today's "not selected" answer; an invalid stage answers 503.
 */
async function admissionRefusal(
  request: NextRequest,
  stage: BrowserSignInStage
): Promise<Response | null> {
  const cookieHeader = request.headers.get('cookie');
  const params = request.nextUrl.searchParams;
  if (stage.kind === 'invalid') {
    // A UTS-bound browser is admitted even when the flag is broken; everyone else gets a
    // retryable 503, never a new UTS issuance.
    return (await hasVerifiedUtsBrowser(cookieHeader))
      ? null
      : browserSessionResponse({
          status: 503,
          text: 'A new sign-in is unavailable. Your current session has not ended.',
        });
  }
  const admitted = await startIsAdmitted(stage, {
    cookieHeader,
    bucketHeader: request.headers.get(SIGNIN_BUCKET_HEADER),
    optIn: single(params, 'entry') === 'internal',
  });
  return admitted ? null : browserSessionResponse({ status: 404 });
}

/**
 * Starts a UTS browser sign-in (design 5.5): a new PKCE transaction in an HTTP-only cookie, then a
 * 303 to the environment's UTS authorization endpoint. 404 wherever the ramp does not serve this
 * browser (the NextAuth sign-in serves there). Only a navigation the app started (or a typed URL)
 * on the origin of the registered callback may start one, since the transaction cookie must come
 * back to that callback. A cross-site or headerless arrival gets a state-free Continue page and
 * makes its fresh start as a same-origin submission. `callbackPath` names the app page to return
 * to; anything that is not a page path returns to `/`. The SSO routing hint is validated once here
 * and carried to UTS as context, never as authority.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const reauth = request.nextUrl.searchParams.getAll('reauth');
  const setup = browserSessionSetup();
  if (setup === null) return setupUnavailable(reauth);
  if (!isAppOriginRequest(setup, request, new URL(request.url))) {
    return browserSessionResponse({ status: 403, text: 'Start the sign-in from the app.' });
  }
  if (isSpeculative(request)) return browserSessionResponse({ status: 204 });
  const legacy = legacyEntry(setup, request.nextUrl.searchParams);
  if (legacy !== null) return legacy;
  if (!isSameOriginNavigation(request)) {
    // A reauth or recovery credential is never echoed through a cross-site page: fail closed.
    if (reauth.length > 0) {
      return browserSessionResponse({ status: 403, text: 'Start the sign-in from the app.' });
    }
    return continuePage(setup, request.nextUrl.searchParams);
  }
  const stage = await readBrowserSignInStage();
  const refused = await admissionRefusal(request, stage);
  if (refused !== null) return refused;
  return startSignIn(request, setup);
}

/** The Continue page's fresh start: a same-origin form submission, validated by `Origin`. */
export async function POST(request: NextRequest): Promise<Response> {
  const reauth = request.nextUrl.searchParams.getAll('reauth');
  const setup = browserSessionSetup();
  if (setup === null) return setupUnavailable(reauth);
  if (!isAppOriginSubmission(setup, request)) {
    return browserSessionResponse({ status: 403, text: 'Start the sign-in from the app.' });
  }
  const legacy = legacyEntry(setup, request.nextUrl.searchParams);
  if (legacy !== null) return legacy;
  const stage = await readBrowserSignInStage();
  const refused = await admissionRefusal(request, stage);
  if (refused !== null) return refused;
  return startSignIn(request, setup);
}

async function startSignIn(request: NextRequest, setup: BrowserSessionSetup): Promise<Response> {
  const params = request.nextUrl.searchParams;
  const reauth = params.getAll('reauth');
  const hint = requestedHint(params) ?? undefined;
  const secure = setup.appOrigin.startsWith('https://');
  const cookieHeader = request.headers.get('cookie');
  const optIn = single(params, 'entry') === 'internal';
  // An ordinary start must not replace a live session, and must not mint a transaction when
  // liveness cannot be checked. The full server auth decides, so a NextAuth, Web-pepper or
  // stage-internal session answers exactly as the app itself would. Without any session cookie
  // the answer is signed out, and the app's auth must not log a failure for every anonymous start.
  let conversion: { userId: string; webSessionId: string } | null = null;
  let endedSession = false;
  const liveRedirect = () => {
    const returnTo = safeReturnPath(single(params, 'callbackPath') ?? '') ?? '/';
    return browserSessionResponse({ status: 303, location: `${setup.appOrigin}${returnTo}` });
  };
  if (
    reauth.length === 0 &&
    (hasUtsBrowserCookie(cookieHeader) || hasNextAuthSessionCookie(cookieHeader))
  ) {
    const state = await getBrowserSessionState();
    if (state.status === 'signed_in') {
      // The stage-0 opt-in is explicit: a NextAuth-signed-in browser the internal stage admits
      // proceeds to UTS bound to its own account, instead of being sent back to the app.
      if (!optIn || state.family === 'uts') return liveRedirect();
      const auth = await getUserFromSessionForCredentialIssuance();
      const stage = await readBrowserSignInStage();
      if (
        auth.user === null ||
        typeof auth.webSessionId !== 'string' ||
        stage.kind !== 'internal' ||
        !(await utsCallbackMayPublish(stage, auth.user))
      ) {
        return liveRedirect();
      }
      conversion = { userId: auth.user.id, webSessionId: auth.webSessionId };
    }
    if (state.status === 'ended') endedSession = true;
    if (state.status === 'unavailable') {
      return browserSessionResponse({
        status: 503,
        text: 'Could not check your sign-in. Reload this page to try again.',
      });
    }
  }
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
    const recover =
      selected.kind === 'recoverable' ||
      (selected.kind === 'ended' && isBrowserStartRecovery(selected.authority));
    if (selected.kind === 'unbound') {
      return browserSessionResponse({
        status: 303,
        location: `${setup.appOrigin}${request.nextUrl.pathname}${request.nextUrl.search}`,
        setCookies: [...expiryCookies, await createBrowserBinding(secure)],
      });
    }
    const authority = selected.kind === 'unavailable' ? undefined : selected.authority;
    const missingCredential = selected.kind === 'missing_credential';
    // An abandoned conversion can leave its reservation live until the issue lease ends. When
    // that flow's NextAuth session is definitively gone, release it so this start can proceed;
    // an auth backend that cannot answer leaves the reservation for the old callback to retry.
    let staleConversionReservation = false;
    if (authority !== undefined && browserReservationIsLive(authority)) {
      const reservation = browserReservation(authority);
      // Release only the conversion whose own claim this reservation is, selected in SQL so a
      // newer unclaimed proof cannot hide it; anything else is left to its callback.
      if (reservation.kind === 'issue' && authority.reservation_hash !== null) {
        const claimedConversion = await readBrowserContinuationForAuthority(
          authority,
          'conversion',
          authority.reservation_hash
        );
        if (claimedConversion !== undefined) {
          const facts = claimedConversion.facts;
          const fact = (name: string): string | null => {
            if (typeof facts !== 'object' || facts === null || !(name in facts)) return null;
            const value = (facts as Record<string, unknown>)[name];
            return typeof value === 'string' ? value : null;
          };
          const webSessionId = fact('nextauth_web_session_id');
          const auth = await getUserFromSessionForCredentialIssuance();
          const unavailable = auth.authFailedResponse?.status === 503;
          const stillValid =
            webSessionId !== null &&
            auth.user !== null &&
            auth.user.id === claimedConversion.user_id &&
            auth.webSessionId === webSessionId;
          if (!unavailable && !stillValid) {
            await releaseBrowserReservation(authority);
            staleConversionReservation = true;
          }
        }
      }
    }
    if (
      authority !== undefined &&
      (recover
        ? isAppOriginSubmission(setup, request)
        : missingCredential ||
          conversion !== null ||
          endedSession ||
          staleConversionReservation ||
          !browserReservationIsLive(authority))
    ) {
      const returnTo = params.getAll('callbackPath');
      const pending =
        reauth.length === 0
          ? startBrowserSignIn(setup, returnTo.length === 1 ? returnTo[0] : null, hint)
          : await startBrowserRecovery(setup, returnTo.length === 1 ? returnTo[0] : null, hint);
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
            conversion === null
              ? {
                  kind: 'uts_start',
                  ...(reauth.length === 0 ? {} : { user_id: authority.user_id }),
                }
              : {
                  kind: 'conversion',
                  user_id: conversion.userId,
                  facts: {
                    nextauth_web_session_id: conversion.webSessionId,
                  },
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
