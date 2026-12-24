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

const PAGES_BRAND_MARK_SVG = `<svg class="mark" width="36" height="36" viewBox="0 0 512 512" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg"><rect class="tile" x="48" y="48" width="416" height="416" rx="96" fill="#1B1D23"/><g transform="matrix(-1 0 0 1 512 0)" fill="#FFFFFF"><path fill-rule="evenodd" d="M262 132H234A81 81 0 0 0 234 294H262ZM231 172A41 41 0 0 0 231 254Z"/><rect x="234" y="132" width="124" height="36"/><rect x="245" y="132" width="34" height="248"/><rect x="305" y="132" width="34" height="248"/></g><path d="M392.75 152Q404 152 404 160.25Q404 152 415.25 152M404 160.25V191.75M392.75 200Q404 200 404 191.75Q404 200 415.25 200" stroke="#00B386" stroke-width="6.75" stroke-linecap="round" stroke-linejoin="round"/><path d="M106.188 208Q124 208 124 221.062Q124 208 141.812 208M124 221.062V270.938M106.188 284Q124 284 124 270.938Q124 284 141.812 284" stroke="#1E9BEA" stroke-width="10.6875" stroke-linecap="round" stroke-linejoin="round"/><path d="M314.312 322Q334 322 334 336.438Q334 322 353.688 322M334 336.438V391.562M314.312 406Q334 406 334 391.562Q334 406 353.688 406" stroke="#E5DD1C" stroke-width="11.8125" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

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
:root{color-scheme:light dark;--bg:oklch(1 0 0);--fg:oklch(0.145 0 0);--muted:oklch(0.556 0 0);--primary:oklch(0.205 0 0);--primary-fg:oklch(0.985 0 0)}
@media (prefers-color-scheme:dark){:root{--bg:oklch(0.145 0 0);--fg:oklch(0.985 0 0);--muted:oklch(0.708 0 0);--primary:oklch(0.922 0 0);--primary-fg:oklch(0.205 0 0)}.tile{stroke:#fff;stroke-opacity:.16;stroke-width:6}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:24px}
main{display:flex;flex-direction:column;align-items:center;gap:12px;text-align:center}
.mark{display:block;animation:pulse 1.8s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.55}}
@media (prefers-reduced-motion:reduce){.mark{animation:none}}
p{margin:0;font-size:14px;color:var(--muted)}
button{margin-top:8px;padding:10px 18px;font:inherit;font-size:14px;font-weight:550;border-radius:8px;border:1px solid transparent;background:var(--primary);color:var(--primary-fg);cursor:pointer}
</style>
</head>
<body>
<main>
${PAGES_BRAND_MARK_SVG}
<p>Signing in to Pages&hellip;</p>
<form id="pages-auth-form" method="POST" action="${action}">
<input type="hidden" name="code" value="${code}">
<input type="hidden" name="state" value="${state}">
<noscript><button type="submit">Continue</button></noscript>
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
