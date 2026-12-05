import type { NextRequest } from 'next/server';
import { z } from 'zod';
import {
  browserSessionResponse,
  browserSessionSetup,
  isAppOriginRequest,
  isSpeculativeRequest,
  startBrowserSignIn,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { normalizeConnectionId } from '@kilocode/web-shared/lib/uts-bff/browser-signin-hint';
import { SIGNIN_BUCKET_HEADER } from '@kilocode/web-shared/lib/uts-bff/browser-signin-bucket';
import {
  readBrowserSignInStage,
  startIsAdmitted,
} from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';

/**
 * The WorkOS IdP-initiated sign-in (the application's Initiate Login URI): an employee clicks the
 * Kilo tile in Okta, Google Workspace or Entra ID, and WorkOS redirects here with the one
 * `connection_id` query parameter its tile click carries.
 *
 * A signed-out browser starts a fresh UTS browser-session flow carrying that connection, and UTS
 * starts the connection's SSO flow at once, so the employee's identity-provider session signs them
 * in without a Kilo page. Everything else answers the ordinary sign-in page: a browser that
 * already holds a Kilo session (a cross-site tile click never replaces or switches it), a browser
 * whose sign-in is not UTS yet, and any query that is not exactly one well-formed `connection_id`
 * (a repeated parameter, an unknown one, a speculative prefetch). No answer reveals whether a
 * connection or organization exists.
 */

/** WorkOS appends one `connection_id`; any other parameter is not an IdP-initiated arrival. */
const InitiateQuerySchema = z.strictObject({ connection_id: z.string() });

/** The validated connection of this arrival, or null. Repeated and unknown names answer null. */
function idpConnectionId(params: URLSearchParams): string | null {
  const query: Record<string, string> = {};
  for (const name of new Set(params.keys())) {
    const values = params.getAll(name);
    if (values.length !== 1) return null;
    query[name] = values[0];
  }
  const parsed = InitiateQuerySchema.safeParse(query);
  return parsed.success ? normalizeConnectionId(parsed.data.connection_id) : null;
}

export async function GET(request: NextRequest): Promise<Response> {
  const setup = browserSessionSetup();
  if (setup === null) return browserSessionResponse({ status: 404 });
  if (!isAppOriginRequest(setup, request, new URL(request.url))) {
    return browserSessionResponse({ status: 403, text: 'Start the sign-in from the app.' });
  }
  if (isSpeculativeRequest(request)) return browserSessionResponse({ status: 204 });

  const signInPage = () =>
    browserSessionResponse({
      status: 303,
      location: `${setup.appOrigin}/users/sign_in?sso=true`,
    });
  const connectionId = idpConnectionId(request.nextUrl.searchParams);
  if (connectionId === null) return signInPage();

  // A browser that already holds a Kilo session keeps it: a cross-site tile click never silently
  // overwrites or switches a signed-in session. An unanswerable check starts nothing either.
  const state = await getBrowserSessionState();
  if (state.status === 'signed_in') {
    return browserSessionResponse({ status: 303, location: `${setup.appOrigin}/` });
  }
  if (state.status === 'unavailable') {
    return browserSessionResponse({
      status: 503,
      text: 'Could not check your sign-in. Reload this page to try again.',
      retryAfterSeconds: state.retryAfterSeconds,
    });
  }

  // The silent start exists only where this browser's sign-in is UTS; the legacy page serves the
  // rest and selects the connection from the address's domain as it always does.
  const stage = await readBrowserSignInStage();
  const admitted = await startIsAdmitted(stage, {
    cookieHeader: request.headers.get('cookie'),
    bucketHeader: request.headers.get(SIGNIN_BUCKET_HEADER),
    optIn: false,
  });
  if (!admitted) return signInPage();

  const started = startBrowserSignIn(setup, null, undefined, connectionId);
  return browserSessionResponse({
    status: 303,
    location: started.location,
    setCookies: [started.setCookie],
  });
}
