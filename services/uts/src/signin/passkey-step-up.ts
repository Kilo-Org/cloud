import { resourceOriginOf } from '@kilocode/uts-contracts';
import type { SignInDeps } from './deps';
import { requestSession } from './handoff';
import { escapeHtml, page, passkeyStepUpPage } from './pages';

/**
 * The passkey step-up page (design 5.14): a handle-backed browser session whose original
 * sign-in was another method (`sso`) proves a fresh passkey here, so the mint's
 * `fresh_passkey` check passes for the step-up-gated staff scopes. Completing the ceremony
 * writes the proof into the session's handle columns (src/signin/passkey/store.ts), which
 * is exactly what the mint reads; nothing on this page is trusted except the session cookie.
 */

/** The admin page an operator returns to when `return_to` is absent or invalid. */
const DEFAULT_RETURN_PATH = '/admin';
const MAX_RETURN_LENGTH = 2048;

/**
 * The absolute Web admin URL this page returns to. `candidate` may be a relative `/admin`
 * path or an absolute URL on this environment's `kilo-api` origin; every other form —
 * another origin, a protocol-relative path, credentials, a path that escapes `/admin` —
 * falls back to the default, so the page can never become an open redirect.
 */
export function stepUpReturnUrl(
  environment: SignInDeps['config']['environment'],
  candidate: string | null
): string {
  const origin = resourceOriginOf(environment, 'kilo-api');
  const fallback = origin === null ? DEFAULT_RETURN_PATH : `${origin}${DEFAULT_RETURN_PATH}`;
  if (origin === null || candidate === null || candidate === '') return fallback;
  if (candidate.length > MAX_RETURN_LENGTH || candidate.includes('\\') || candidate.includes('@')) {
    return fallback;
  }
  const absolute = candidate.startsWith('http://') || candidate.startsWith('https://');
  if (!absolute && (!candidate.startsWith('/') || candidate.includes('//'))) return fallback;
  let url: URL;
  try {
    url = new URL(candidate, `${origin}/`);
  } catch {
    return fallback;
  }
  if (url.origin !== origin || url.username !== '' || url.password !== '') return fallback;
  if (url.pathname.includes('//')) return fallback;
  if (url.pathname !== DEFAULT_RETURN_PATH && !url.pathname.startsWith(`${DEFAULT_RETURN_PATH}/`)) {
    return fallback;
  }
  return `${origin}${url.pathname}${url.search}${url.hash}`;
}

/**
 * A live session without a handle cannot get a step-up-gated token: only a handle-backed
 * session has the columns the mint reads. The recovery is the Web admin page's re-auth
 * flow, which mints a fresh handle, never a UTS-only sign-in.
 */
function recoveryPage(deps: SignInDeps): Response {
  const origin = resourceOriginOf(deps.config.environment, 'kilo-api');
  const recovery = `${DEFAULT_RETURN_PATH}?reauth_required=1`;
  const href = origin === null ? recovery : `${origin}${recovery}`;
  const signIn = `/users/sign_in?callbackPath=${encodeURIComponent(DEFAULT_RETURN_PATH)}`;
  const signInHref = origin === null ? signIn : `${origin}${signIn}`;
  return page(
    'Verify your identity',
    'message',
    `<p>Return to the admin page and sign in again through Kilo, then retry this action.</p>
<p><a class="button" href="${escapeHtml(href)}">Return to the admin page</a></p>
<p><a href="${escapeHtml(signInHref)}">If you are signed out of Kilo, sign in here first</a></p>`,
    200
  );
}

export async function handlePasskeyStepUpPage(
  request: Request,
  deps: SignInDeps
): Promise<Response> {
  const session = await requestSession(request, deps);
  if (session === null || session.hasHandle !== true) return recoveryPage(deps);
  const returnTo = stepUpReturnUrl(
    deps.config.environment,
    new URL(request.url).searchParams.get('return_to')
  );
  return passkeyStepUpPage(returnTo, deps.config.relyingParty.rpId);
}
