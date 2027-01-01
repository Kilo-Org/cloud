import { LANDING_URL } from '@kilocode/web-shared/lib/constants';
import {
  isBrowserSessionCredential,
  type PrivilegedCredentialKind,
} from '@kilocode/web-shared/lib/admin/privileged-access';

/**
 * Origin checks for request admission.
 *
 * Each check compares the browser-sent `Origin` with the host the request
 * addressed, rather than a configured URL: the dev server binds 0.0.0.0 and a
 * local browser may use 127.0.0.1, which a configured origin rejects.
 */

/**
 * Resolve the origin a request addressed from proxy forwarding headers.
 *
 * Prefers `x-forwarded-host` over `host`, uses the first `x-forwarded-proto`
 * value (falling back to the request URL scheme), and returns `null` for
 * malformed hosts or non-http(s) schemes. `fallbackOrigin` applies only when
 * no host header is present, for callers that allow a configured origin.
 */
export function addressedOrigin(request: Request, fallbackOrigin?: string): string | null {
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
  if (!host) return fallbackOrigin ?? null;

  try {
    const proto =
      request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() ||
      new URL(request.url).protocol.replace(/:$/, '');
    if (proto !== 'http' && proto !== 'https') return null;
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return null;
  }
}

/**
 * Whether the request's `Origin` names the origin it addressed.
 *
 * Answers `undefined` when the request carries no `Origin`, so the caller falls
 * back to Fetch Metadata.
 */
function originMatchesAddressedHost(request: Request): boolean | undefined {
  const origin = request.headers.get('origin');
  if (!origin) return undefined;

  const expected = addressedOrigin(request);
  if (!expected) return false;

  try {
    return new URL(origin).origin === expected;
  } catch {
    return false;
  }
}

/**
 * Whether a state-changing request (a form submission or a `fetch` POST) came
 * from the app origin: `Origin`, which the browser sends on every POST, names
 * the host it addressed, or `Sec-Fetch-Site` reports this origin. When both are
 * present they must agree: a host-matching `Origin` does not admit a submission
 * whose Fetch Metadata reports a different origin, and `Sec-Fetch-Site: none`
 * never passes. A request that carries neither signal is refused.
 */
export function isSameOriginSubmission(request: Request): boolean {
  const originMatches = originMatchesAddressedHost(request);
  const fetchSite = request.headers.get('sec-fetch-site');

  if (originMatches !== undefined) {
    return originMatches && (fetchSite === null || fetchSite === 'same-origin');
  }

  return fetchSite === 'same-origin';
}

/**
 * Whether a state-changing request could be a cross-site forgery of the browser
 * session. For a route that admits both a session cookie and a bearer: a request
 * without an `Authorization` header can only authenticate by cookie, so it must
 * come from the app origin. A bearer client (CLI, extension, mobile) sends no
 * browser signals and is exempt; a cross-site page cannot attach that header
 * without a CORS preflight these routes never grant.
 */
export function isForgeableCookieSubmission(request: Request): boolean {
  return !request.headers.has('authorization') && !isSameOriginSubmission(request);
}

/**
 * Whether the request is authenticated by a browser session (or fails closed
 * when the credential is absent and no `Authorization` header is present).
 */
export function isBrowserSessionAuth(
  auth: { credential?: PrivilegedCredentialKind },
  request: Request
): boolean {
  if (isBrowserSessionCredential(auth.credential)) return true;
  return auth.credential === undefined && !request.headers.has('authorization');
}

/**
 * Whether a browser states that this submission comes from another origin. For
 * an anonymous route native clients call: a request that carries neither
 * `Origin` nor `Sec-Fetch-Site` is not a browser submission and is not refused.
 */
export function isDeclaredCrossOriginSubmission(request: Request): boolean {
  const declaresOrigin = request.headers.has('origin') || request.headers.has('sec-fetch-site');
  return declaresOrigin && !isSameOriginSubmission(request);
}

/**
 * Whether a top-level navigation was started by the app itself, or is a
 * deliberate direct navigation (a typed URL or a bookmark).
 *
 * `Sec-Fetch-Site` is the signal a browser sends on a navigation, because a
 * top-level GET usually carries no `Origin`. Only `same-origin` and `none` pass:
 * every other value names a page outside this origin, and such a navigation
 * carries the session cookie. When the request carries both signals they must
 * agree, so an `Origin` that names this host does not admit a navigation that
 * Fetch Metadata reports from elsewhere. A request with neither signal is
 * refused.
 */
export function isSameOriginNavigation(request: Request): boolean {
  const fetchSite = request.headers.get('sec-fetch-site');
  const fetchMetadataAdmits = fetchSite === 'same-origin' || fetchSite === 'none';

  const originMatches = originMatchesAddressedHost(request);
  if (originMatches === undefined) return fetchMetadataAdmits;

  return originMatches && (fetchSite === null || fetchMetadataAdmits);
}

/** The first-party origins a trusted navigation may arrive from. */
const TRUSTED_FIRST_PARTY_ORIGINS: Record<string, true> = {
  'https://kilo.ai': true,
  'https://www.kilo.ai': true,
  'https://app.kilo.ai': true,
  'https://docs.kilo.ai': true,
};

/** The marketing origin a first-party page may navigate from. */
function landingOrigin(): string | null {
  try {
    return new URL(LANDING_URL).origin;
  } catch {
    return null;
  }
}

/**
 * Whether a user-activated top-level document navigation arrived from a trusted
 * first-party Kilo origin on a sibling subdomain. This admits only a deliberate
 * click (Fetch Metadata `navigate`/`document`/`?1`) from `same-site` whose
 * `Referer` origin is on the explicit first-party allowlist. A missing or
 * untrusted `Referer`, an `Origin` header that differs from the Referer origin,
 * a cross-site arrival, or a navigation without user activation never passes,
 * so callers keep their Continue interstitial for those arrivals. Callers must
 * keep strictly same-origin admission for credential-bearing requests such as
 * reauth.
 */
export function isTrustedFirstPartyDocumentNavigation(request: Request): boolean {
  if (request.headers.get('sec-fetch-site') !== 'same-site') return false;
  if (request.headers.get('sec-fetch-mode') !== 'navigate') return false;
  if (request.headers.get('sec-fetch-dest') !== 'document') return false;
  if (request.headers.get('sec-fetch-user') !== '?1') return false;
  const referer = request.headers.get('referer');
  if (!referer) return false;
  let refererOrigin: string;
  try {
    refererOrigin = new URL(referer).origin;
  } catch {
    return false;
  }
  const landing = landingOrigin();
  if (TRUSTED_FIRST_PARTY_ORIGINS[refererOrigin] !== true && refererOrigin !== landing)
    return false;
  const origin = request.headers.get('origin');
  if (origin !== null) {
    let originValue: string;
    try {
      originValue = new URL(origin).origin;
    } catch {
      return false;
    }
    if (originValue !== refererOrigin) return false;
  }
  return true;
}
