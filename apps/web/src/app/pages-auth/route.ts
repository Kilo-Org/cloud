import { NextResponse, type NextRequest } from 'next/server';
import {
  renderUtsHtmlPage,
  utsHtmlSecurityHeaders,
} from '@kilocode/web-shared/lib/uts-bff/html-page';
import { getUserFromSessionForCredentialIssuanceOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { pagesAuthAcceptMode } from '@/lib/pages-auth/pages-auth-accept';
import { isPagesAuthAudience, pagesAuthCallbackUrl } from '@/lib/pages-auth/pages-auth-clients';
import {
  createPagesAuthCode,
  PAGES_AUTH_CHALLENGE_PATTERN,
  PAGES_AUTH_STATE_PATTERN,
} from '@/lib/pages-auth/pages-auth-code';

/** The one value of a query parameter, or null when it is absent or repeated. */
function single(params: URLSearchParams, name: string): string | null {
  const [value, ...others] = params.getAll(name);
  return value !== undefined && others.length === 0 ? value : null;
}

function invalidLink(): NextResponse {
  return new NextResponse(
    renderUtsHtmlPage({
      title: 'Sign-in link not valid',
      message: 'This sign-in link is not valid.',
      tone: 'error',
      detail:
        'This deployment sign-in link is invalid or has expired. Start a new sign-in from the deployment, or return to Kilo.',
      primaryAction: { kind: 'link', label: 'Return to Kilo', href: '/' },
    }),
    { status: 400, headers: utsHtmlSecurityHeaders() }
  );
}

function unavailable(retryHref = '/'): NextResponse {
  return new NextResponse(
    renderUtsHtmlPage({
      title: 'Sign-in temporarily unavailable',
      message: 'This sign-in is temporarily unavailable.',
      tone: 'warning',
      primaryAction: { kind: 'link', label: 'Try again', href: retryHref },
      secondaryAction: { label: 'Return to Kilo', href: '/' },
    }),
    { status: 503, headers: utsHtmlSecurityHeaders() }
  );
}

/**
 * Signs a person in to a Pages deployment with their Kilo session.
 *
 * Pages sends the browser here with its `audience` (`pages-dev`), a `state`
 * and the `challenge` it minted. A person without a session signs in first and
 * comes back. The browser is then sent to the deployment's fixed callback,
 * which Kilo looks up from the audience, with a short-lived code bound to that
 * challenge and the same `state`, and Pages trades the code for who signed in
 * (`/api/pages-auth/exchange`).
 *
 * Only a web session counts: a request carrying an Authorization header is
 * sent to sign in, as on the other pages that issue something for a session.
 * The link is checked before anyone is asked to sign in, so a link naming
 * an unknown deployment, or missing its challenge, never starts a sign-in.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  // An unknown acceptance mode is a configuration fault: 503 before the link is judged, so it can
  // never fold into a 400 invalid link.
  if (pagesAuthAcceptMode() === null)
    return unavailable(`${request.nextUrl.pathname}${request.nextUrl.search}`);
  const params = request.nextUrl.searchParams;
  const audience = single(params, 'audience');
  const state = single(params, 'state');
  const challenge = single(params, 'challenge');

  if (
    !audience ||
    !state ||
    !PAGES_AUTH_STATE_PATTERN.test(state) ||
    !challenge ||
    !PAGES_AUTH_CHALLENGE_PATTERN.test(challenge) ||
    !isPagesAuthAudience(audience)
  ) {
    return invalidLink();
  }

  // The challenge must survive the sign-in round trip, or the callback has no verifier to check.
  const returnPath = `/pages-auth?${new URLSearchParams({
    audience,
    state,
    challenge,
  }).toString()}`;
  const user = await getUserFromSessionForCredentialIssuanceOrRedirect(
    `/users/sign_in?callbackPath=${encodeURIComponent(returnPath)}`
  );

  const code = await createPagesAuthCode({ userId: user.id, audience, state, challenge });
  const callbackUrl = pagesAuthCallbackUrl(audience, { code, state });
  if (!callbackUrl) return invalidLink();
  const response = NextResponse.redirect(callbackUrl, 303);
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}
