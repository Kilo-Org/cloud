import { UTS_AUTHORIZE_PATH, type UtsEnvironment, firstPartyClient } from '@kilocode/uts-contracts';
import { resolveWebRedirect } from '../oauth/clients';
import { paramsOf } from '../oauth/params';

/** The base `returnTo` resolves against: a return path that leaves it names another origin. */
const RETURN_BASE = 'https://issuer.invalid';

/**
 * The client origin a sign-in page's `form-action` names beside `'self'`.
 *
 * Browsers apply `form-action` to every redirect that follows a form submission. A sign-in form
 * answers with a redirect to `returnTo`. When `returnTo` is an authorization request of the web
 * BFF `kilo-web`, the hand-off approves it without another page (src/signin/handoff.ts), and
 * `/authorize` redirects on to the BFF's callback on another origin. Every other authorization
 * request first shows an issuer page: the confirm page for a native client and the consent page
 * for a third-party client. Each of those pages names its own redirect in its policy.
 *
 * `returnTo` comes from a form field, or from the identity store that kept it, so this function
 * checks it the way `/authorize` does through the shared `resolveWebRedirect`: the path must be the
 * authorization endpoint, `client_id` must name the web client exactly once, and `redirect_uri`
 * must appear at most once and resolve to a URI the client registered for `environment` (or an
 * omitted parameter resolves to the sole registered URI). The result is that resolved URI's
 * origin, and only when the URI is HTTPS, or HTTP in development where loopback acceptance is
 * owned by `isRegisteredWebRedirect`/`isKiloWebLoopbackRedirect`. In every other case the result
 * is null, and the page keeps `form-action 'self'`.
 */
export function clientReturnOrigin(
  returnTo: string | null,
  environment: UtsEnvironment
): string | null {
  if (returnTo === null) return null;
  let url: URL;
  try {
    url = new URL(returnTo, RETURN_BASE);
  } catch {
    return null;
  }
  if (url.origin !== RETURN_BASE || url.pathname !== UTS_AUTHORIZE_PATH) return null;
  const params = paramsOf(url.searchParams);
  const clientId = params.one('client_id');
  if (clientId.status !== 'present') return null;
  const client = firstPartyClient(clientId.value);
  if (client?.kind !== 'confidential_web') return null;
  const resolution = resolveWebRedirect(client, environment, params.one('redirect_uri'));
  if (resolution.status !== 'resolved') return null;
  // A resolved URI is a constant of the client registry or a validated development loopback, so
  // it always parses.
  const redirect = new URL(resolution.redirectUri);
  if (redirect.protocol === 'https:') return redirect.origin;
  if (environment === 'development' && redirect.protocol === 'http:') return redirect.origin;
  return null;
}
