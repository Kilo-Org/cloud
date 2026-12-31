import type { NextRequest } from 'next/server';
import { captureException } from '@sentry/nextjs';
import {
  KILO_WEB_START_PATH,
  UTS_SIGNIN_MODE_PARAM,
  UTS_SIGNIN_MODE_SIGNUP,
} from '@kilocode/uts-contracts';
import {
  browserProblemResponse,
  browserResetResponse,
  browserSessionResponse,
  browserSessionSetup,
  isAppOriginRequest,
  isAppOriginSubmission,
  isSpeculativeRequest,
  safeReturnPath,
  startBrowserRecovery,
  startBrowserSignIn,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { signInRoutingHint } from '@kilocode/web-shared/lib/uts-bff/browser-signin-hint';
import { getBrowserSessionStateWithAuthority } from '@kilocode/web-shared/lib/user/server';
import {
  hasNextAuthSessionCookie,
  hasUtsBrowserCookie,
  isSecureBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  isSameOriginNavigation,
  isTrustedFirstPartyDocumentNavigation,
} from '@/lib/auth/same-origin';
import { credentialSessionRef } from '@kilocode/web-shared/lib/uts-bff/credential-issuer';
import { utsStartHref } from '@/lib/auth/uts-start-path';
import {
  browserReservation,
  browserReservationIsLive,
  createBrowserBindingWithContinuation,
  isBrowserStartRecovery,
  pendingBrowserEnd,
  readBrowserAuthority,
  recoverBrowserAuthority,
  staleBrowserAuthorityCookies,
  storeBrowserContinuation,
  type BrowserAuthority,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { registerSignupJa4 } from '@kilocode/web-shared/lib/uts-bff/signup-ja4';
import { isUtsBrowserStartRateLimited } from '@/lib/auth/uts-browser-start-rate-limit';
import { getPostgresErrorCode } from '@/lib/db-errors';

const FINISH_SIGN_OUT_PATH = '/users/finish-sign-out';
const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

type StartOperation =
  | 'read_authority'
  | 'start_sign_in'
  | 'rate_limit'
  | 'recover_authority'
  | 'create_binding'
  | 'store_continuation';

function sanitizedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error';
}

/** One structured line per unexpected start exception: bounded operation and error metadata only. */
function reportStartError(operation: StartOperation, error: unknown): void {
  const errorName = sanitizedErrorName(error);
  const errorCode = getPostgresErrorCode(error);
  console.error(
    JSON.stringify({
      event: 'uts.start.error',
      route: KILO_WEB_START_PATH,
      operation,
      errorName,
      ...(errorCode === null ? {} : { errorCode }),
    })
  );
  const sanitized = new Error(`UTS start failed: ${operation}`);
  sanitized.name = errorName;
  captureException(sanitized, {
    tags: {
      route: KILO_WEB_START_PATH,
      operation,
      ...(errorCode === null ? {} : { errorCode }),
    },
  });
}

/** The one value of a query parameter; absent and repeated are both null. */
function single(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? values[0] : null;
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
  const returnTo = single(params, 'callbackPath');
  const hint = requestedHint(params);
  const formAction = `${setup.appOrigin}${utsStartHref({
    callbackPath: returnTo !== null && safeReturnPath(returnTo) !== null ? returnTo : undefined,
    sso: hint?.sso,
    domain: hint?.domain,
    mode: single(params, UTS_SIGNIN_MODE_PARAM) === UTS_SIGNIN_MODE_SIGNUP ? 'signup' : undefined,
  })}`;
  return browserSessionResponse({
    status: 200,
    referrerPolicy: 'same-origin',
    html: {
      title: 'Sign in to Kilo.',
      message: 'Finish signing in from this page.',
      primaryAction: { kind: 'post', label: 'Continue to Kilo', action: formAction },
      formActionOrigins: [setup.appOrigin],
      referrerPolicy: 'same-origin',
    },
  });
}

function startFromAppRefused(appOrigin: string): Response {
  return browserProblemResponse({
    status: 403,
    title: 'Sign in from Kilo',
    message: 'Start the sign-in from the app.',
    tone: 'error',
    primaryAction: { kind: 'link', label: 'Go to sign-in', href: `${appOrigin}/users/sign_in` },
    secondaryAction: { label: 'Return to Kilo', href: `${appOrigin}/` },
    appOrigin,
  });
}

async function setupUnavailable(
  reauth: readonly string[],
  accountPageHref = '/profile'
): Promise<Response> {
  return reauth.length === 0
    ? browserProblemResponse({
        status: 404,
        title: 'Sign-in is not available',
        message: 'Sign-in is not available on this deployment.',
        tone: 'error',
        primaryAction: { kind: 'link', label: 'Return to Kilo', href: '/' },
      })
    : browserProblemResponse({
        status: 503,
        title: 'Sign-in is unavailable',
        message: 'A new sign-in is unavailable. Your current session has not ended.',
        tone: 'warning',
        primaryAction: { kind: 'link', label: 'Reload account page', href: accountPageHref },
        secondaryAction: { label: 'Return to Kilo', href: '/' },
      });
}

function accountPageHrefFor(params: URLSearchParams): string {
  return safeReturnPath(single(params, 'callbackPath') ?? '') ?? '/profile';
}

/**
 * Starts a UTS browser sign-in (design 5.5): a new PKCE transaction in an HTTP-only cookie, then a
 * 303 to the environment's UTS authorization endpoint. Only a navigation the app started (or a typed URL)
 * on the origin of the registered callback may start one, since the transaction cookie must come
 * back to that callback. A cross-site or headerless arrival gets a state-free Continue page and
 * makes its fresh start as a same-origin submission. `callbackPath` names the app page to return
 * to; anything that is not a page path returns to `/`. The SSO routing hint is validated once here
 * and carried to UTS as context, never as authority.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const reauth = request.nextUrl.searchParams.getAll('reauth');
  const setup = browserSessionSetup();
  if (setup === null)
    return setupUnavailable(reauth, accountPageHrefFor(request.nextUrl.searchParams));
  if (!isAppOriginRequest(setup, request, new URL(request.url))) {
    return startFromAppRefused(setup.appOrigin);
  }
  if (isSpeculativeRequest(request)) return browserSessionResponse({ status: 204 });
  if (!isSameOriginNavigation(request)) {
    // A reauth or recovery credential is never echoed through a cross-site page: fail closed.
    if (reauth.length > 0) {
      return startFromAppRefused(setup.appOrigin);
    }
    // A user-activated top-level document navigation from a trusted first-party
    // Kilo origin starts directly; every other arrival keeps the Continue page.
    if (!isTrustedFirstPartyDocumentNavigation(request)) {
      return continuePage(setup, request.nextUrl.searchParams);
    }
  }
  return startSignIn(request, setup);
}

/** The Continue page's fresh start: a same-origin form submission, validated by `Origin`. */
export async function POST(request: NextRequest): Promise<Response> {
  const reauth = request.nextUrl.searchParams.getAll('reauth');
  const setup = browserSessionSetup();
  if (setup === null)
    return setupUnavailable(reauth, accountPageHrefFor(request.nextUrl.searchParams));
  if (!isAppOriginSubmission(setup, request)) {
    return startFromAppRefused(setup.appOrigin);
  }
  return startSignIn(request, setup);
}

async function startSignIn(request: NextRequest, setup: BrowserSessionSetup): Promise<Response> {
  const params = request.nextUrl.searchParams;
  const reauth = params.getAll('reauth');
  const hint = requestedHint(params) ?? undefined;
  const mode =
    single(params, UTS_SIGNIN_MODE_PARAM) === UTS_SIGNIN_MODE_SIGNUP ? 'signup' : undefined;
  const secure = isSecureBrowserAuthority(setup);
  const cookieHeader = request.headers.get('cookie');
  // An ordinary start must not replace a live session, and must not mint a transaction when
  // liveness cannot be checked. The full server auth decides, so a NextAuth, Web-pepper or UTS
  // session answers exactly as the app itself would. Without any session cookie the answer is
  // signed out, and the app's auth must not log a failure for every anonymous start.
  let endedSession = false;
  const isPost = request.method === 'POST';
  const retryHref = `${KILO_WEB_START_PATH}${request.nextUrl.search}`;
  const accountPageHref = accountPageHrefFor(params);
  const tryAgainAction = isPost
    ? {
        kind: 'post' as const,
        label: 'Try again',
        action: `${setup.appOrigin}${KILO_WEB_START_PATH}${request.nextUrl.search}`,
      }
    : { kind: 'link' as const, label: 'Try again', href: retryHref };

  // A POST that succeeds ends as a 200 handoff page, never a 303: the posting page's
  // `form-action` CSP governs a POST's whole redirect chain, so the chain is broken here and
  // the browser follows the destination as a fresh GET from the handoff page.
  const succeed = (destination: string, setCookies: readonly string[]) =>
    isPost
      ? browserSessionResponse({
          status: 200,
          setCookies,
          handoff: { title: 'Continue to Kilo', destination, appOrigin: setup.appOrigin },
        })
      : browserSessionResponse({ status: 303, location: destination, setCookies });
  const liveRedirect = () => {
    const returnTo = safeReturnPath(single(params, 'callbackPath') ?? '') ?? '/';
    return succeed(`${setup.appOrigin}${returnTo}`, []);
  };
  // The scoped authority read that decided the liveness check above, reused below instead of
  // a second `readBrowserAuthority` on the same request snapshot. Undefined when the liveness
  // check ran no scoped read (unscoped UTS / legacy paths), where the read below still runs.
  let authorityRead: BrowserAuthorityRead | undefined;
  if (
    reauth.length === 0 &&
    (hasUtsBrowserCookie(cookieHeader) || hasNextAuthSessionCookie(cookieHeader))
  ) {
    const { state, authorityRead: scopedAuthorityRead } =
      await getBrowserSessionStateWithAuthority();
    authorityRead = scopedAuthorityRead;
    if (state.status === 'signed_in') return liveRedirect();
    endedSession = state.status === 'signed_out' && state.retirement !== undefined;
    // Competing sign-ins never resolve on a retry: only resetting this browser recovers it.
    if (authorityRead?.kind === 'unavailable' && authorityRead.competing) {
      return browserResetResponse(setup.appOrigin);
    }
    if (state.status === 'unavailable') {
      return browserProblemResponse({
        status: 503,
        retryAfterSeconds: state.retryAfterSeconds,
        title: 'Sign-in could not be checked',
        message: 'Could not check your sign-in. Reload this page to try again.',
        tone: 'warning',
        primaryAction: tryAgainAction,
        ...(isPost
          ? { formActionOrigins: [setup.appOrigin], referrerPolicy: 'same-origin' as const }
          : {}),
        secondaryAction: { label: 'Return to Kilo', href: '/' },
        appOrigin: setup.appOrigin,
      });
    }
  }
  let expiryCookies: readonly string[] = [];
  let started: { location: string; setCookie: string } | undefined;
  let operation: StartOperation = 'read_authority';
  try {
    const selected = authorityRead ?? (await readBrowserAuthority(cookieHeader, secure));
    if (selected.kind === 'unavailable' && selected.competing) {
      return browserResetResponse(setup.appOrigin);
    }
    if (reauth.length > 0 && selected.kind === 'unavailable') {
      return browserProblemResponse({
        status: 503,
        title: 'Sign-in could not be checked',
        message: 'Could not check your sign-in. Your current session has not ended.',
        tone: 'warning',
        primaryAction: { kind: 'link', label: 'Reload account page', href: accountPageHref },
        secondaryAction: { label: 'Return to Kilo', href: '/' },
        appOrigin: setup.appOrigin,
      });
    }
    // Computed once, before any early answer, so a stray authority cookie whose binding is
    // gone is expired on every response, not only when a new binding is minted.
    expiryCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
    if (
      reauth.length > 0 &&
      (reauth.length !== 1 ||
        selected.kind !== 'current' ||
        selected.authority.family !== 'uts' ||
        selected.authority.user_id === null ||
        reauth[0] !== credentialSessionRef(selected.authority.generation))
    ) {
      return browserProblemResponse({
        status: 409,
        setCookies: expiryCookies,
        title: 'Your sign-in has changed',
        message: 'Your sign-in has changed. Reload the account page.',
        tone: 'error',
        primaryAction: { kind: 'link', label: 'Reload account page', href: accountPageHref },
        secondaryAction: { label: 'Return to Kilo', href: '/' },
        appOrigin: setup.appOrigin,
      });
    }
    const recover =
      selected.kind === 'recoverable' ||
      (selected.kind === 'ended' && isBrowserStartRecovery(selected.authority));
    // A fresh (unbound, non-reauth) browser mints its binding row, its `uts_start`
    // continuation and its cookie in one CTE below, once the sign-in transaction exists:
    // the admitted arrival already carries the app origin, so no second hop is needed, and
    // the cookie is emitted only after that insert succeeds. Every other arrival keeps its
    // existing authority row and the locked continuation path.
    // The reauth guard above already refused any `reauth.length > 0` arrival when not `current`,
    // so an unbound or stale `selected` is always a fresh non-reauth sign-in. A stale set names
    // no session and its presented cookies are expired above, so it is replaced here.
    const freshBinding = selected.kind === 'unbound' || selected.kind === 'stale';
    const authority: BrowserAuthority | undefined =
      selected.kind !== 'unbound' && selected.kind !== 'stale' && selected.kind !== 'unavailable'
        ? selected.authority
        : undefined;
    const missingCredential = selected.kind === 'missing_credential';
    // A trusted same-site GET admitted for recovery cannot submit as the app origin, so
    // it continues through the same-origin POST form instead of failing unavailable.
    if (
      recover &&
      !isPost &&
      isTrustedFirstPartyDocumentNavigation(request) &&
      !isAppOriginSubmission(setup, request)
    ) {
      return continuePage(setup, params);
    }
    // A browser that still owes a sign-out cannot sign in: its callback refuses to claim over the
    // pending end on every attempt. Wherever `/api/auth/uts/end` accepts this browser, it first
    // finishes that sign-out from its own page; no transaction starts and nothing is stored. A
    // recoverable browser's plain end is taken over by the recovery below instead. Without its
    // credential only production's by-subject end of a rotated end_all needs no handle; such a
    // browser goes there while that end is still in flight too, since its start below would
    // ignore the live reservation and mint a transaction its callback can never claim.
    const pendingEnd = authority === undefined ? null : pendingBrowserEnd(authority);
    const reservation = authority === undefined ? undefined : browserReservation(authority);
    if (
      (pendingEnd !== null &&
        (selected.kind === 'current' ||
          (pendingEnd === 'end_all' && selected.kind === 'recoverable'))) ||
      (selected.kind === 'missing_credential' &&
        setup.environment === 'production' &&
        reservation?.kind === 'end_all' &&
        reservation.phase === 'retire')
    ) {
      const returnTo = safeReturnPath(single(params, 'callbackPath') ?? '');
      const query = returnTo === null ? '' : `?${new URLSearchParams({ callbackPath: returnTo })}`;
      return succeed(`${setup.appOrigin}${FINISH_SIGN_OUT_PATH}${query}`, expiryCookies);
    }
    if (
      freshBinding ||
      (authority !== undefined &&
        (recover
          ? isAppOriginSubmission(setup, request)
          : missingCredential || endedSession || !browserReservationIsLive(authority)))
    ) {
      operation = 'start_sign_in';
      const returnTo = params.getAll('callbackPath');
      const pending =
        reauth.length === 0
          ? startBrowserSignIn(setup, returnTo.length === 1 ? returnTo[0] : null, hint, null, mode)
          : await startBrowserRecovery(
              setup,
              returnTo.length === 1 ? returnTo[0] : null,
              hint,
              mode
            );
      if (pending === null) {
        return browserProblemResponse({
          status: 503,
          title: 'Sign-in is unavailable',
          message: 'A new sign-in is unavailable. Your current session has not ended.',
          tone: 'warning',
          primaryAction: { kind: 'link', label: 'Reload account page', href: accountPageHref },
          secondaryAction: { label: 'Return to Kilo', href: '/' },
          appOrigin: setup.appOrigin,
        });
      }
      const rateLimitedResponse = () =>
        browserProblemResponse({
          status: 429,
          setCookies: expiryCookies,
          title: 'Too many sign-in attempts',
          message: 'Too many sign-in attempts. Wait a moment and try again.',
          tone: 'warning',
          primaryAction: tryAgainAction,
          ...(isPost
            ? { formActionOrigins: [setup.appOrigin], referrerPolicy: 'same-origin' as const }
            : {}),
          secondaryAction: { label: 'Return to Kilo', href: '/' },
          appOrigin: setup.appOrigin,
        });
      operation = 'rate_limit';
      if (await isUtsBrowserStartRateLimited(request)) {
        return rateLimitedResponse();
      }
      const state = pending.state;
      if (recover) {
        operation = 'recover_authority';
        const ja4Abort = new AbortController();
        const registration = registerSignupJa4(request, pending.location, setup, {
          signal: ja4Abort.signal,
        });
        let recovered;
        try {
          recovered = await recoverBrowserAuthority(selected, cookieHeader, secure, state);
        } catch (error) {
          ja4Abort.abort();
          await registration;
          throw error;
        }
        if (recovered === undefined) {
          ja4Abort.abort();
          await registration;
          return browserProblemResponse({
            status: 503,
            title: 'Sign-in could not start',
            message: 'This browser could not start sign-in yet.',
            tone: 'warning',
            primaryAction: tryAgainAction,
            ...(isPost
              ? { formActionOrigins: [setup.appOrigin], referrerPolicy: 'same-origin' as const }
              : {}),
            secondaryAction: { label: 'Return to Kilo', href: '/' },
            appOrigin: setup.appOrigin,
          });
        }
        await registration;
        expiryCookies = recovered.setCookies;
      } else if (freshBinding) {
        operation = 'create_binding';
        const ja4Abort = new AbortController();
        const registration = registerSignupJa4(request, pending.location, setup, {
          signal: ja4Abort.signal,
        });
        let created;
        try {
          created = await createBrowserBindingWithContinuation(secure, state, 600);
        } catch (error) {
          ja4Abort.abort();
          await registration;
          throw error;
        }
        await registration;
        expiryCookies = [...expiryCookies, created.cookie];
      } else {
        operation = 'store_continuation';
        // Entered only on the established-authority condition above, so the row is present.
        if (authority === undefined) throw new Error('Browser authority is unavailable');
        const ja4Abort = new AbortController();
        const registration = registerSignupJa4(request, pending.location, setup, {
          signal: ja4Abort.signal,
        });
        let stored;
        try {
          stored = await storeBrowserContinuation(
            state,
            authority,
            {
              kind: 'uts_start',
              ...(reauth.length === 0 ? {} : { user_id: authority.user_id }),
            },
            600
          );
        } catch (error) {
          ja4Abort.abort();
          await registration;
          throw error;
        }
        if (stored === false) {
          ja4Abort.abort();
          await registration;
          return rateLimitedResponse();
        }
        await registration;
      }
      started = pending;
    }
  } catch (error) {
    reportStartError(operation, error);
  }
  if (started === undefined) {
    return browserProblemResponse({
      status: 503,
      setCookies: expiryCookies,
      title: 'Sign-in could not start',
      message: 'This browser could not start sign-in yet.',
      tone: 'warning',
      primaryAction: tryAgainAction,
      ...(isPost
        ? { formActionOrigins: [setup.appOrigin], referrerPolicy: 'same-origin' as const }
        : {}),
      secondaryAction: { label: 'Return to Kilo', href: '/' },
      appOrigin: setup.appOrigin,
    });
  }
  // JA4 registration ran alongside the admitted browser-authority write, fail-open, and was
  // cancelled on a rejected or non-admitting write, so both settled before this redirect to UTS
  // (the recovery branch included, its location unchanged).
  return succeed(started.location, [started.setCookie, ...expiryCookies]);
}
