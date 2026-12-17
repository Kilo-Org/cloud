import type { NextRequest } from 'next/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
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
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  browserReservationIsLive,
  createBrowserBindingWithContinuation,
  isBrowserStartRecovery,
  readBrowserAuthority,
  recoverBrowserAuthority,
  staleBrowserAuthorityCookies,
  storeBrowserContinuation,
  type BrowserAuthority,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { getBrowserSessionStateWithAuthority } from '@kilocode/web-shared/lib/user/server';
import { registerSignupJa4 } from '@kilocode/web-shared/lib/uts-bff/signup-ja4';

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

export async function GET(request: NextRequest): Promise<Response> {
  const setup = browserSessionSetup();
  const retryHref = `/api/auth/uts/sso/initiate${request.nextUrl.search}`;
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

  const secure = setup.appOrigin.startsWith('https://');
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
  try {
    const selected = authorityRead ?? (await readBrowserAuthority(cookieHeader, secure));
    if (selected.kind === 'unavailable') return startUnavailable([], retryHref, setup.appOrigin);
    // Computed before any early answer, so a stray authority cookie whose binding is gone is
    // expired on every response, not only when a new binding is minted.
    expiryCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
    // An unbound browser mints its binding row, continuation and cookie in one CTE below, after
    // the sign-in transaction exists: the admitted arrival already carries the app origin, so no
    // second hop is needed, and the cookie is emitted only after the atomic insert succeeds.
    const freshBinding = selected.kind === 'unbound' || selected.kind === 'stale';
    const authority: BrowserAuthority | undefined =
      selected.kind !== 'unbound' && selected.kind !== 'stale' && selected.kind !== 'unavailable'
        ? selected.authority
        : undefined;
    const recovering: Extract<BrowserAuthorityRead, { kind: 'recoverable' | 'ended' }> | null =
      selected.kind === 'recoverable'
        ? selected
        : selected.kind === 'ended' && isBrowserStartRecovery(selected.authority)
          ? selected
          : null;
    // Another tab's live sign-in for this browser owns the generation; start nothing for it.
    if (
      !freshBinding &&
      recovering === null &&
      selected.kind !== 'missing_credential' &&
      authority !== undefined &&
      browserReservationIsLive(authority)
    ) {
      return startUnavailable(expiryCookies, retryHref, setup.appOrigin);
    }
    // A recovery here is a tile click, never an explicit reauth: the authority is reconciled to an
    // ended generation, and the transaction is the ordinary sign-in the callback consumes. Only
    // `/api/auth/uts/start`'s `reauth` sends a signed recovery request.
    const started = startBrowserSignIn(setup, null, undefined, connectionId);
    if (recovering !== null) {
      const recovered = await recoverBrowserAuthority(
        recovering,
        cookieHeader,
        secure,
        started.state
      );
      if (recovered === undefined)
        return startUnavailable(expiryCookies, retryHref, setup.appOrigin);
      expiryCookies = recovered.setCookies;
    } else if (freshBinding) {
      const created = await createBrowserBindingWithContinuation(secure, started.state, 600);
      expiryCookies = [...expiryCookies, created.cookie];
    } else {
      // Entered only on the established-authority condition above, so the row is present.
      if (authority === undefined) throw new Error('Browser authority is unavailable');
      // The callback consumes this continuation and publishes the browser session under it.
      await storeBrowserContinuation(started.state, authority, { kind: 'uts_start' }, 600);
    }
    // The final handoff to UTS only: register this request's JA4, fail-open, location unchanged.
    await registerSignupJa4(request, started.location, setup);
    return browserSessionResponse({
      status: 303,
      location: started.location,
      setCookies: [started.setCookie, ...expiryCookies],
    });
  } catch {
    return startUnavailable(expiryCookies, retryHref, setup.appOrigin);
  }
}
