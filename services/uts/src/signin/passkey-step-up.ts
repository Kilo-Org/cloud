import { UTS_PASSKEY_STEP_UP_PATH, resourceOriginOf } from '@kilocode/uts-contracts';
import { classifyFailure } from '../oauth/errors';
import type { SignInDeps } from './deps';
import { rateLimitedPage } from './flows';
import { requestSession } from './handoff';
import { anonymousWriteRetryAfter } from './limits';
import { requestNetwork } from './network';
import {
  PRODUCTION_SECRETS_REAUTH_PATH,
  escapeHtml,
  page,
  passkeyStepUpPage,
  unavailablePage,
} from './pages';
import { stepUpPurposeForAdminPath, type StepUpPurpose } from './step-up-purpose';
import type { BrowserSession } from './store';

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
const REAUTH_AWARE_ADMIN_PATHS = new Set([
  '/admin/secrets',
  '/admin/read-proxy',
  '/admin/signing-keys',
]);

/**
 * The scope a step-up page's validated destination is for. An explicit `scope` query parameter
 * must match the path's own scope; a mismatch fails closed to a generic step-up.
 */
export function stepUpPurposeForRequest(
  destination: URL,
  requestedScope: string | null
): StepUpPurpose {
  const pathPurpose = stepUpPurposeForAdminPath(destination.pathname);
  if (pathPurpose === null) return 'generic';
  if (requestedScope !== null && requestedScope !== pathPurpose) return 'generic';
  return pathPurpose;
}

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
function recoveryHref(webOrigin: string, destination: URL): string {
  if (REAUTH_AWARE_ADMIN_PATHS.has(destination.pathname)) {
    const url = new URL(destination);
    url.searchParams.set('reauth_required', '1');
    return url.toString();
  }
  return `${webOrigin}${PRODUCTION_SECRETS_REAUTH_PATH}`;
}

function recoveryPage(webOrigin: string, destination: URL): Response {
  const { pathname, search } = destination;
  const callbackPath = `${pathname}${search}`;
  const signInHref = `${webOrigin}/users/sign_in?callbackPath=${encodeURIComponent(callbackPath)}`;
  const pageLabel =
    pathname === '/admin/read-proxy'
      ? 'admin read-proxy'
      : pathname === '/admin/secrets'
        ? 'admin secrets'
        : pathname === '/admin/signing-keys'
          ? 'admin signing-keys'
          : 'admin re-authentication';
  return page(
    'Verify your identity',
    'message',
    `<p>Return to the ${pageLabel} page and sign in again through Kilo, then retry this action.</p>
<p><a class="button" href="${escapeHtml(recoveryHref(webOrigin, destination))}">Return to the ${pageLabel} page</a></p>
<p><a href="${escapeHtml(signInHref)}">If you are signed out of Kilo, sign in here first</a></p>`,
    200
  );
}

/** The issuer session id the page and its verification are bound to (a UUID). */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function handlePasskeyStepUpPage(
  request: Request,
  deps: SignInDeps
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const response = page('Verify your identity', 'message', '<p>This page takes GET.</p>', 405);
    response.headers.set('Allow', 'GET, HEAD');
    return response;
  }
  // One network window bounds these page reads before any session read reaches the store.
  const networkRetryAfter = anonymousWriteRetryAfter(
    requestNetwork(request).clientIp,
    'passkey_step_up_page'
  );
  if (networkRetryAfter !== null) return rateLimitedPage(networkRetryAfter, null);
  // The validated return target is also where a failed load retries, so it is read first.
  const url = new URL(request.url);
  const returnTo = stepUpReturnUrl(deps.config.environment, url.searchParams.get('return_to'));
  const destination = new URL(returnTo, url);
  const requestedScope = url.searchParams.get('scope');
  const purpose = stepUpPurposeForRequest(destination, requestedScope);
  // The Web session that started this flow must be the issuer session behind the cookie.
  const expectedSessionId = url.searchParams.get('session_id');
  let session: BrowserSession | null;
  try {
    session = await requestSession(request, deps);
  } catch (error) {
    // A retry keeps every validated parameter, so it reaches the same page and the same binding.
    const retryQuery = new URLSearchParams({ return_to: returnTo });
    if (requestedScope !== null && requestedScope.length <= 256) {
      retryQuery.set('scope', requestedScope);
    }
    if (expectedSessionId !== null && SESSION_ID.test(expectedSessionId)) {
      retryQuery.set('session_id', expectedSessionId);
    }
    return unavailablePage(
      classifyFailure(error, 'passkey_step_up_page') === 'retryable',
      `${UTS_PASSKEY_STEP_UP_PATH}?${retryQuery.toString()}`,
      null,
      destination.toString(),
      'Return to the admin page'
    );
  }
  const webOrigin = resourceOriginOf(deps.config.environment, 'kilo-api') ?? '';
  if (session === null || session.hasHandle !== true) return recoveryPage(webOrigin, destination);
  if (
    expectedSessionId !== null &&
    (!SESSION_ID.test(expectedSessionId) ||
      expectedSessionId.toLowerCase() !== session.sessionId.toLowerCase())
  ) {
    return recoveryPage(webOrigin, destination);
  }
  return passkeyStepUpPage(
    returnTo,
    deps.config.relyingParty.rpId,
    recoveryHref(webOrigin, destination),
    session.sessionId,
    purpose
  );
}
