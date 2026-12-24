import { createHash } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import {
  renderUtsHtmlPage,
  utsHtmlSecurityHeaders,
} from '@kilocode/web-shared/lib/uts-bff/html-page';
import {
  getUserFromSessionForCredentialIssuance,
  userOrRedirect,
} from '@kilocode/web-shared/lib/user/server';
import { isPagesAuthAudience, pagesAuthCallbackAction } from '@/lib/pages-auth/pages-auth-clients';
import {
  createPagesAuthCode,
  PAGES_AUTH_CHALLENGE_PATTERN,
  PAGES_AUTH_STATE_PATTERN,
} from '@/lib/pages-auth/pages-auth-code';

const AUTO_SUBMIT_SCRIPT = "document.getElementById('pages-auth-form')?.submit();";
const AUTO_SUBMIT_SCRIPT_HASH = createHash('sha256').update(AUTO_SUBMIT_SCRIPT).digest('base64');

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function renderFormPostPage(params: { action: string; code: string; state: string }): string {
  const action = escapeHtmlAttr(params.action);
  const code = escapeHtmlAttr(params.code);
  const state = escapeHtmlAttr(params.state);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Signing in to Pages</title>
<style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,-apple-system,sans-serif;padding:24px}
main{max-width:360px;text-align:center}
p{margin:0 0 16px;font-size:15px}
button{padding:10px 18px;font:inherit;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer}
</style>
</head>
<body>
<main>
<p>Completing sign-in to Pages&hellip;</p>
<form id="pages-auth-form" method="POST" action="${action}">
<input type="hidden" name="code" value="${code}">
<input type="hidden" name="state" value="${state}">
<button type="submit">Continue</button>
</form>
</main>
<script>${AUTO_SUBMIT_SCRIPT}</script>
</body>
</html>`;
}

function formPostHeaders(callbackOrigin: string, serverTiming: string): HeadersInit {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    // strict-origin keeps the Origin header intact on cross-origin form POST
    // (no-referrer causes browsers to send Origin: null, which Pages rejects).
    'Referrer-Policy': 'strict-origin',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Server-Timing': serverTiming,
    'Content-Security-Policy': [
      "default-src 'none'",
      `script-src 'sha256-${AUTO_SUBMIT_SCRIPT_HASH}'`,
      "style-src 'unsafe-inline'",
      `form-action ${callbackOrigin}`,
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
  };
}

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

/**
 * Signs a person in to a Pages deployment with their Kilo session.
 *
 * Pages sends the browser here with its `audience` (`pages` or `pages-dev`), a `state`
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

  const startedAt = performance.now();
  // The challenge must survive the sign-in round trip, or the callback has no verifier to check.
  const returnPath = `/pages-auth?${new URLSearchParams({
    audience,
    state,
    challenge,
  }).toString()}`;
  const authStartedAt = performance.now();
  const auth = await getUserFromSessionForCredentialIssuance({ DANGEROUS_allowBlockedUsers: true });
  const authMs = Math.max(0, Math.round(performance.now() - authStartedAt));
  const user = await userOrRedirect(
    auth,
    `/users/sign_in?callbackPath=${encodeURIComponent(returnPath)}`
  );

  const codeStartedAt = performance.now();
  const code = await createPagesAuthCode({
    userId: user.id,
    audience,
    state,
    challenge,
    ...(auth.ssoSourceOrganizationId === undefined
      ? {}
      : { ssoSourceOrganizationId: auth.ssoSourceOrganizationId }),
    ...(auth.browserSessionSsoOrganization === undefined
      ? {}
      : { browserSessionSsoOrganization: auth.browserSessionSsoOrganization }),
  });
  const codeMs = Math.max(0, Math.round(performance.now() - codeStartedAt));
  const callbackAction = pagesAuthCallbackAction(audience);
  if (!callbackAction) return invalidLink();
  const callbackOrigin = new URL(callbackAction).origin;
  const totalMs = Math.max(0, Math.round(performance.now() - startedAt));
  const serverTiming = `auth;dur=${authMs}, code;dur=${codeMs}, total;dur=${totalMs}`;
  return new NextResponse(renderFormPostPage({ action: callbackAction, code, state }), {
    status: 200,
    headers: formPostHeaders(callbackOrigin, serverTiming),
  });
}
