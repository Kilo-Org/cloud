import type { NextRequest } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { KILO_WEB_SSO_INITIATE_PATH } from '@kilocode/uts-contracts';
import {
  browserProblemResponse,
  browserSessionResponse,
  browserSessionSetup,
  isAppOriginRequest,
  isSpeculativeRequest,
  startBrowserSignIn,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { normalizeConnectionId } from '@kilocode/web-shared/lib/uts-bff/browser-signin-hint';
import {
  hasNextAuthSessionCookie,
  hasUtsBrowserCookie,
  isSecureBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  browserReservationIsLive,
  createBrowserBindingWithContinuation,
  isBrowserStartRecovery,
  readBrowserAuthority,
  recoverBrowserAuthority,
  staleBrowserAuthorityCookies,
  storeBrowserContinuation,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { getBrowserSessionStateWithAuthority } from '@kilocode/web-shared/lib/user/server';
import { registerSignupJa4 } from '@kilocode/web-shared/lib/uts-bff/signup-ja4';
import { isUtsBrowserStartRateLimited } from '@/lib/auth/uts-browser-start-rate-limit';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { ERROR_NAME_PATTERN } from '@/lib/sanitize-error-for-telemetry';

const ROUTE = KILO_WEB_SSO_INITIATE_PATH;

type InitiateOperation =
  | 'read_authority'
  | 'rate_limit'
  | 'start_sign_in'
  | 'create_binding'
  | 'recover_authority'
  | 'store_continuation';

function sanitizedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  if (normalizeConnectionId(error.name) !== null) return 'Error';
  return ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error';
}

/** One structured line per unexpected initiate exception: bounded operation and error metadata only. */
function reportInitiateError(operation: InitiateOperation, error: unknown): void {
  const errorCode = getPostgresErrorCode(error);
  const errorName = sanitizedErrorName(error);
  console.error(
    JSON.stringify({
      event: 'uts.sso_initiate.error',
      route: ROUTE,
      operation,
      errorName,
      ...(errorCode === null ? {} : { errorCode }),
    })
  );
  const reported = new Error(`UTS SSO initiate failed: ${operation}`);
  reported.name = errorName;
  captureException(reported, {
    tags: {
      route: ROUTE,
      operation,
      errorName,
      ...(errorCode === null ? {} : { errorCode }),
    },
  });
}

/**
 * The WorkOS IdP-initiated sign-in (the application's Initiate Login URI): an employee clicks the
 * Kilo tile in Okta, Google Workspace or Entra ID, and WorkOS redirects here with the one
 * `connection_id` query parameter its tile click carries.
 *
 * A signed-out browser starts a fresh UTS browser-session flow carrying that connection, and UTS
 * shows its one-click confirmation card before anything starts, so the employee's identity-provider
 * session signs them in after one click. Everything else answers the ordinary sign-in page: a browser
 * that already holds a Kilo session (a cross-site tile click never replaces or switches it), a
 * browser whose sign-in is not UTS yet, and any query that is not exactly one well-formed
 * `connection_id`. No answer reveals whether a connection or organization exists.
 */

/** The validated connection of this arrival, or null. Any other name or a repeat answers null. */
function idpConnectionId(params: URLSearchParams): string | null {
  const entries = [...params.entries()];
  if (entries.length !== 1) return null;
  const [name, value] = entries[0] ?? [];
  return name === 'connection_id' && typeof value === 'string'
    ? normalizeConnectionId(value)
    : null;
}

/**
 * Whether the request's Fetch Metadata, when the browser sent it, describes a top-level document
 * navigation. A WorkOS tile click redirects here as one. An explicit subresource request (an
 * image, a script, a fetch) is never a sign-in arrival and must start nothing.
 */
function isDocumentNavigation(request: Request): boolean {
  const dest = request.headers.get('sec-fetch-dest');
  const mode = request.headers.get('sec-fetch-mode');
  return (dest === null || dest === 'document') && (mode === null || mode === 'navigate');
}

/** The legacy Enterprise SSO page: where this deployment signs in until UTS serves it. */
function signInPage(setup: { appOrigin: string } | null): Response {
  const origin = setup?.appOrigin ?? APP_URL;
  return browserSessionResponse({ status: 303, location: `${origin}/users/sign_in?sso=true` });
}

function startUnavailable(
  setCookies: readonly string[] = [],
  retryHref = '/users/sign_in?sso=true',
  appOrigin?: string
): Response {
  return browserProblemResponse({
    status: 503,
    setCookies,
    title: 'Sign-in could not start',
    message: 'Could not start the sign-in. Reload this page to try again.',
    tone: 'warning',
    primaryAction: { kind: 'link', label: 'Try again', href: retryHref },
    secondaryAction: {
      label: 'Sign in with SSO',
      href: appOrigin ? `${appOrigin}/users/sign_in?sso=true` : '/users/sign_in?sso=true',
    },
    appOrigin: appOrigin ?? null,
  });
}

function startRateLimited(
  setCookies: readonly string[] = [],
  retryHref = '/users/sign_in?sso=true',
  appOrigin?: string
): Response {
  return browserProblemResponse({
    status: 429,
    setCookies,
    title: 'Too many sign-in attempts',
    message: 'Too many sign-in attempts. Wait a moment and try again.',
    tone: 'warning',
    primaryAction: { kind: 'link', label: 'Try again', href: retryHref },
    secondaryAction: {
      label: 'Sign in with SSO',
      href: appOrigin ? `${appOrigin}/users/sign_in?sso=true` : '/users/sign_in?sso=true',
    },
    appOrigin: appOrigin ?? null,
  });
}

export async function GET(request: NextRequest): Promise<Response> {
  const setup = browserSessionSetup();
  const retryHref = `${KILO_WEB_SSO_INITIATE_PATH}${request.nextUrl.search}`;
  // No UTS browser sign-in in this deployment (off, or an emergency rollback): the app's
  // Enterprise SSO page signs the employee in, on the canonical app origin (never the Host).
  if (setup === null) return signInPage(null);
  if (!isAppOriginRequest(setup, request, new URL(request.url)) || !isDocumentNavigation(request)) {
    return browserProblemResponse({
      status: 403,
      title: 'Sign in from Kilo',
      message: 'Start the sign-in from the app.',
      tone: 'error',
      primaryAction: {
        kind: 'link',
        label: 'Sign in with SSO',
        href: `${setup.appOrigin}/users/sign_in?sso=true`,
      },
      secondaryAction: { label: 'Return to Kilo', href: `${setup.appOrigin}/` },
      appOrigin: setup.appOrigin,
    });
  }
  if (isSpeculativeRequest(request)) return browserSessionResponse({ status: 204 });

  const connectionId = idpConnectionId(request.nextUrl.searchParams);
  if (connectionId === null) return signInPage(setup);

  const secure = isSecureBrowserAuthority(setup);
  const cookieHeader = request.headers.get('cookie');
  // A browser that already holds a Kilo session keeps it: a cross-site tile click never silently
  // overwrites or switches a signed-in session. An unanswerable check starts nothing either.
  // Without a session cookie the answer is signed out, so no authority row is read for liveness.
  let authorityRead: BrowserAuthorityRead | undefined;
  if (hasUtsBrowserCookie(cookieHeader) || hasNextAuthSessionCookie(cookieHeader)) {
    const checked = await getBrowserSessionStateWithAuthority();
    authorityRead = checked.authorityRead;
    const state = checked.state;
    if (state.status === 'signed_in') {
      return browserSessionResponse({ status: 303, location: `${setup.appOrigin}/` });
    }
    if (state.status === 'unavailable') {
      return browserProblemResponse({
        status: 503,
        retryAfterSeconds: state.retryAfterSeconds,
        title: 'Sign-in could not be checked',
        message: 'Could not check your sign-in. Reload this page to try again.',
        tone: 'warning',
        primaryAction: { kind: 'link', label: 'Try again', href: retryHref },
        secondaryAction: {
          label: 'Sign in with SSO',
          href: `${setup.appOrigin}/users/sign_in?sso=true`,
        },
        appOrigin: setup.appOrigin,
      });
    }
  }

  let expiryCookies: readonly string[] = [];
  let operation: InitiateOperation = 'read_authority';
  try {
    const selected = authorityRead ?? (await readBrowserAuthority(cookieHeader, secure));
    if (selected.kind === 'unavailable') return startUnavailable([], retryHref, setup.appOrigin);
    // Computed before any early answer, so a stray authority cookie whose binding is gone is
    // expired on every response, not only when a new binding is minted. A cookie-less browser
    // presents nothing stale to expire.
    if (cookieHeader !== null || selected.kind !== 'unbound') {
      expiryCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
    }
    // An unbound browser mints its binding row, continuation and cookie in one CTE, after the
    // sign-in transaction exists: the admitted arrival already carries the app origin, so no
    // second hop is needed, the cookie is emitted only after the atomic insert succeeds, and there
    // is no authority row yet whose live reservation could belong to another tab.
    if (selected.kind === 'unbound' || selected.kind === 'stale') {
      operation = 'rate_limit';
      if (await isUtsBrowserStartRateLimited(request)) {
        return startRateLimited(expiryCookies, retryHref, setup.appOrigin);
      }
      operation = 'start_sign_in';
      const started = startBrowserSignIn(setup, null, undefined, connectionId);
      operation = 'create_binding';
      const created = await createBrowserBindingWithContinuation(secure, started.state, 600);
      expiryCookies = [...expiryCookies, created.cookie];
      // Register only once the transaction is issued; refusal answers above never call UTS.
      await registerSignupJa4(request, started.location, setup);
      return browserSessionResponse({
        status: 303,
        location: started.location,
        setCookies: [started.setCookie, ...expiryCookies],
      });
    }
    const authority = selected.authority;
    const recovering: Extract<BrowserAuthorityRead, { kind: 'recoverable' | 'ended' }> | null =
      selected.kind === 'recoverable'
        ? selected
        : selected.kind === 'ended' && isBrowserStartRecovery(selected.authority)
          ? selected
          : null;
    // Another tab's live sign-in for this browser owns the generation; start nothing for it.
    // A missing credential has no generation of its own to protect.
    if (
      recovering === null &&
      selected.kind !== 'missing_credential' &&
      browserReservationIsLive(authority)
    ) {
      return startUnavailable(expiryCookies, retryHref, setup.appOrigin);
    }
    // A recovery here is a tile click, never an explicit reauth: the authority is reconciled to an
    // ended generation, and the transaction is the ordinary sign-in the callback consumes. Only
    // `/api/auth/uts/start`'s `reauth` sends a signed recovery request.
    operation = 'rate_limit';
    if (await isUtsBrowserStartRateLimited(request)) {
      return startRateLimited(expiryCookies, retryHref, setup.appOrigin);
    }
    operation = 'start_sign_in';
    const started = startBrowserSignIn(setup, null, undefined, connectionId);
    if (recovering !== null) {
      operation = 'recover_authority';
      const recovered = await recoverBrowserAuthority(
        recovering,
        cookieHeader,
        secure,
        started.state
      );
      if (recovered === undefined)
        return startUnavailable(expiryCookies, retryHref, setup.appOrigin);
      expiryCookies = recovered.setCookies;
    } else {
      operation = 'store_continuation';
      // The callback consumes this continuation and publishes the browser session under it.
      const stored = await storeBrowserContinuation(
        started.state,
        authority,
        { kind: 'uts_start' },
        600
      );
      if (stored === false) {
        return startRateLimited(expiryCookies, retryHref, setup.appOrigin);
      }
    }
    // Register only for the issued transaction this 303 redirects to; every success path awaits
    // it, while a refusal never sends the request.
    await registerSignupJa4(request, started.location, setup);
    return browserSessionResponse({
      status: 303,
      location: started.location,
      setCookies: [started.setCookie, ...expiryCookies],
    });
  } catch (error) {
    reportInitiateError(operation, error);
    return startUnavailable(expiryCookies, retryHref, setup.appOrigin);
  }
}
