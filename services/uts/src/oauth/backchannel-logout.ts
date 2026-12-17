import { withTimeoutSignal } from '@kilocode/worker-utils';
import type { UtsConfig } from '../env';
import { publicHostProblem } from '../third-party/metadata';
import {
  type IdTokenSignOutcome,
  type LogoutTokenSignerAccess,
  logoutTokenClaims,
} from '../token/mint';

/**
 * OIDC Back-Channel Logout 1.0 section 2.5: UTS tells a relying party that a session ended by
 * POSTing a signed Logout Token to the relying party's `backchannel_logout_uri`. The URI is one a
 * client published, so the request UTS makes is guarded as the Client ID Metadata Document fetch
 * is (src/third-party/metadata.ts):
 * - the URI is HTTPS on the default port, in its canonical form, without credentials or a
 *   fragment (section 2.2 allows a query), and its host is a public domain name: never an IP
 *   literal, a single label, `localhost`, a private name space or a Kilo-owned zone;
 * - no redirect is followed, and the whole request ends within 5 seconds;
 * - the answer's body is never read.
 */

/** The longest `backchannel_logout_uri` UTS reads, as for a registered redirect URI. */
export const BACKCHANNEL_LOGOUT_URI_MAX_LENGTH = 2048;

/** The whole delivery, headers included, ends by then. */
export const BACKCHANNEL_LOGOUT_TIMEOUT_MS = 5_000;

/** `fetch` as the deployed Worker calls it. */
export type BackchannelFetcher = (url: string, init: RequestInit) => Promise<Response>;

/** Why `uri` cannot be a `backchannel_logout_uri` UTS delivers to, or null when it can. */
export function backchannelLogoutUriProblem(uri: string): string | null {
  if (uri.length > BACKCHANNEL_LOGOUT_URI_MAX_LENGTH) return 'too long';
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return 'not a URL';
  }
  if (url.protocol !== 'https:') return 'not HTTPS';
  if (url.href !== uri) return 'not in canonical form';
  if (url.username !== '' || url.password !== '') return 'carries credentials';
  if (url.port !== '') return 'names a port';
  if (uri.includes('#')) return 'has a fragment';
  return publicHostProblem(url.hostname);
}

export type BackchannelDelivery =
  | { status: 'delivered' }
  /** The URI or the claims are not acceptable, or the relying party refused the token. */
  | { status: 'refused'; reason: string }
  /** Signing or the relying party failed; a later attempt can succeed. */
  | { status: 'unavailable'; reason: string };

/**
 * Signs a Logout Token for `clientId`'s session `sid` of `subject` and POSTs it to `uri` as
 * `application/x-www-form-urlencoded` `logout_token=<jwt>` (section 2.5). A `200` or `204` answer
 * is delivered (section 2.8); a `5xx`, `408`, `429`, a timeout or a failed fetch is unavailable;
 * any other answer (a redirect, or the relying party refusing the token) is refused. Every failure
 * is an outcome, never a throw.
 */
export async function deliverBackchannelLogout(
  input: { uri: string; clientId: string; subject: string; sid: string },
  deps: {
    config: UtsConfig;
    sign: LogoutTokenSignerAccess;
    fetcher: BackchannelFetcher;
    nowSeconds: number;
  }
): Promise<BackchannelDelivery> {
  const problem = backchannelLogoutUriProblem(input.uri);
  if (problem !== null) return { status: 'refused', reason: `backchannel_logout_uri ${problem}` };
  const claims = logoutTokenClaims(deps.config, input, deps.nowSeconds);
  if (claims === null) return { status: 'refused', reason: 'invalid claims' };
  let signed: IdTokenSignOutcome;
  try {
    signed = await deps.sign(claims);
  } catch {
    return { status: 'unavailable', reason: 'signer unavailable' };
  }
  if (signed.status === 'unavailable') {
    return { status: 'unavailable', reason: 'signer unavailable' };
  }
  if (signed.status === 'misconfigured') return { status: 'refused', reason: 'signer refused' };
  let status: number;
  try {
    status = await withTimeoutSignal(BACKCHANNEL_LOGOUT_TIMEOUT_MS, async signal => {
      const response = await deps.fetcher(input.uri, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ logout_token: signed.token }).toString(),
        signal,
      });
      void response.body?.cancel().catch(() => undefined);
      return response.status;
    });
  } catch {
    return { status: 'unavailable', reason: 'fetch failed or timed out' };
  }
  if (status === 200 || status === 204) return { status: 'delivered' };
  if (status >= 500 || status === 408 || status === 429) {
    return { status: 'unavailable', reason: `status ${status}` };
  }
  return { status: 'refused', reason: `status ${status}` };
}
