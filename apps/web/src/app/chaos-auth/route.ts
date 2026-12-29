import { createHash } from 'node:crypto';
import { redirect } from 'next/navigation';
import { NextResponse, type NextRequest } from 'next/server';
import {
  renderUtsHtmlPage,
  utsHtmlSecurityHeaders,
} from '@kilocode/web-shared/lib/uts-bff/html-page';
import {
  getUserFromSessionForCredentialIssuance,
  userOrRedirect,
} from '@kilocode/web-shared/lib/user/server';
import { chaosAuthClient } from '@/lib/chaos-auth/chaos-auth-clients';
import {
  CHAOS_AUTH_CODE_CHALLENGE_PATTERN,
  CHAOS_AUTH_STATE_PATTERN,
  createChaosAuthCode,
} from '@/lib/chaos-auth/chaos-auth-code';

const AUTO_SUBMIT_SCRIPT = "document.getElementById('chaos-auth-form')?.submit();";
const AUTO_SUBMIT_SCRIPT_HASH = createHash('sha256').update(AUTO_SUBMIT_SCRIPT).digest('base64');

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

const CHAOS_BRAND_MARK_SVG = `<svg class="mark" width="36" height="36" viewBox="0 0 512 512" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg"><rect class="tile" x="48" y="48" width="416" height="416" rx="96" fill="#1B1D23"/><g fill="#FFFFFF"><path fill-rule="evenodd" d="M256 112L400 188V324L256 400L112 324V188L256 112ZM256 164L160 216V296L256 348L352 296V216L256 164Z"/><circle cx="256" cy="256" r="28"/></g></svg>`;

function renderFormPostPage(params: { action: string; code: string; state: string }): string {
  const action = escapeHtmlAttr(params.action);
  const code = escapeHtmlAttr(params.code);
  const state = escapeHtmlAttr(params.state);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Signing in to Kilo Chaos</title>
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
${CHAOS_BRAND_MARK_SVG}
<p>Signing in to Kilo Chaos&hellip;</p>
<form id="chaos-auth-form" method="POST" action="${action}">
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
    // (no-referrer causes browsers to send Origin: null, which the callback rejects).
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
        'This Kilo Chaos sign-in link is invalid or has expired. Start a new sign-in from the client, or return to Kilo.',
      primaryAction: { kind: 'link', label: 'Return to Kilo', href: '/' },
    }),
    { status: 400, headers: utsHtmlSecurityHeaders() }
  );
}

/**
 * Starts a Kilo Chaos operator sign-in with their Kilo UTS browser session.
 *
 * The Kilo Chaos client sends the browser here with its registered `audience`, a `state`
 * and the S256 `code_challenge` it minted. The link is validated before anyone is asked to
 * sign in, so an unknown audience, an invalid or repeated parameter, or an unregistered callback
 * origin never starts a sign-in. A person without an active UTS browser session signs in first
 * and returns with the same query; a blocked account goes to the blocked page.
 *
 * The browser is then sent by form POST to the audience's fixed callback
 * (`/api/auth/kilo/callback` at its registered origin) with a short-lived, single-use code bound
 * to the signing-in subject, audience, `state` and `code_challenge`. The code is returned only in
 * the POST body, never in a URL, and the answer mints no Kilo session or bearer.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const params = request.nextUrl.searchParams;
  const audience = single(params, 'audience');
  const state = single(params, 'state');
  const challenge = single(params, 'code_challenge');

  const client =
    audience === null ||
    !CHAOS_AUTH_STATE_PATTERN.test(state ?? '') ||
    !CHAOS_AUTH_CODE_CHALLENGE_PATTERN.test(challenge ?? '')
      ? null
      : chaosAuthClient(audience);
  if (audience === null || state === null || challenge === null || client === null) {
    return invalidLink();
  }

  const startedAt = performance.now();
  const returnPath = `/chaos-auth?${new URLSearchParams({
    audience,
    state,
    code_challenge: challenge,
  }).toString()}`;
  const signInUrl = `/users/sign_in?callbackPath=${encodeURIComponent(returnPath)}`;
  const authStartedAt = performance.now();
  const auth = await getUserFromSessionForCredentialIssuance({ DANGEROUS_allowBlockedUsers: true });
  const authMs = Math.max(0, Math.round(performance.now() - authStartedAt));
  if (auth.user && auth.browserSessionFamily !== 'uts') {
    redirect(`/users/reconnect?callbackPath=${encodeURIComponent(returnPath)}`);
  }
  const user = await userOrRedirect(auth, signInUrl);

  const codeStartedAt = performance.now();
  const code = await createChaosAuthCode({
    userId: user.id,
    audience,
    state,
    codeChallenge: challenge,
  });
  const codeMs = Math.max(0, Math.round(performance.now() - codeStartedAt));
  const callbackAction = `${client.callbackOrigin}${client.callbackPath}`;
  const callbackOrigin = new URL(callbackAction).origin;
  const totalMs = Math.max(0, Math.round(performance.now() - startedAt));
  const serverTiming = `auth;dur=${authMs}, code;dur=${codeMs}, total;dur=${totalMs}`;
  return new NextResponse(renderFormPostPage({ action: callbackAction, code, state }), {
    status: 200,
    headers: formPostHeaders(callbackOrigin, serverTiming),
  });
}
